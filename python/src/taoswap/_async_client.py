from __future__ import annotations

import asyncio
import contextlib
import math
import time
from collections.abc import AsyncIterator, Callable
from typing import Any, cast

import httpx

from taoswap._client import _RETRIED, DEFAULT_BASE_URL, _BaseClient, _json, _Pacing, _PausedTooLong, _Walk
from taoswap._types import (
    AccountLedger,
    AccountTransactions,
    Metagraph,
    NetworkStats,
    PaginatedTrade,
    PortfolioBalance,
    PortfolioPnlApy,
    PriceHistory,
    SearchResults,
    SubnetDetailV2,
    SubnetHistoryV2,
    SubnetListV2,
    SubnetPriceHistory,
    SubnetValidators,
    ValidatorDetailV2,
    ValidatorHistory,
    ValidatorList,
)

# Indirection so tests can drive the clock.
_now = time.monotonic
_sleep = asyncio.sleep


class _AsyncPacer(_Pacing):
    """The pacing of one AsyncTaoswap across its tasks. No lock: the schedule only changes between two awaits."""

    def __init__(self, requests_per_second: float, max_in_flight: int) -> None:
        super().__init__(requests_per_second, max_in_flight, contextlib.nullcontext())
        self._slots = asyncio.BoundedSemaphore(max_in_flight)

    def _time(self) -> float:
        return _now()

    @contextlib.asynccontextmanager
    async def slot(self, max_pause: float = math.inf) -> AsyncIterator[None]:
        """Waits for this request's turn, or raises _PausedTooLong once a pause would hold it longer than max_pause."""
        async with self._slots:
            while True:
                now, start = self._book(max_pause)
                if start > now:
                    await _sleep(start - now)
                # A 429 seen by another task while this one slept moves the pause: take a later slot.
                if self._resumed():
                    break
            yield


class AsyncTaoswap(_BaseClient):
    """Asyncio client for https://api.taoswap.org, with the options, methods, pacing and errors of Taoswap. No API key."""

    _http: httpx.AsyncClient
    _pacer: _AsyncPacer

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        *,
        user_agent: str | None = None,
        timeout: float = 30.0,
        requests_per_second: float = 4.0,
        max_in_flight: int = 4,
        max_retries: int = 2,
        max_retry_wait: float = 60.0,
        on_deprecation: Callable[[dict[str, str | None]], None] | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        super().__init__(base_url, timeout, max_retries, max_retry_wait, on_deprecation)
        self._http = httpx.AsyncClient(transport=transport, **self._http_options(user_agent))
        self._pacer = _AsyncPacer(requests_per_second, max_in_flight)

    async def __aenter__(self) -> AsyncTaoswap:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    async def get(self, path: str, **params: Any) -> Any:
        """GET one operation and return its JSON. `{name}` placeholders in the path take the parameter of that name."""
        resolved, query = self._prepare(path, params)
        return _json(await self._send(resolved, query))

    async def paginate(
        self,
        path: str,
        *,
        list_key: str | None = None,
        max_items: int | None = None,
        max_pages: int | None = None,
        allow_truncated: bool = False,
        **params: Any,
    ) -> AsyncIterator[Any]:
        """Yield each row of the answer's list as Taoswap.paginate does, for `async for`, with the same errors at the same points."""
        walk = _Walk(path, list_key, max_items, max_pages, allow_truncated, params)
        while walk.next_page(self.url(path, **walk.query)):
            for row in walk.rows(await self.get(path, **walk.query)):
                yield row

    async def _send(self, path: str, query: dict[str, str]) -> httpx.Response:
        attempt = 0
        while True:
            self._refuse_while_held(path, query)
            try:
                async with self._pacer.slot(self._max_retry_wait):
                    response = await self._http.get(path, params=query)
            except _PausedTooLong as exc:
                raise self._held(exc.paused, path, query) from None
            except httpx.TimeoutException as exc:
                raise self._timed_out(path, query) from exc
            except _RETRIED as exc:
                await _sleep(self._network_retry(exc, attempt, path, query))
                attempt += 1
                continue
            wait = self._retry_wait(response, attempt)
            if wait is None:
                self._check_deprecation(response)
                return response
            if wait:
                await _sleep(wait)
            attempt += 1

    # The stable operations, as on Taoswap.

    async def subnets(self, **params: Any) -> SubnetListV2:
        """Every subnet, root included, in one answer: GET /v2/subnets/."""
        return cast(SubnetListV2, await self.get("/v2/subnets/", **params))

    async def subnet(self, netuid: int, **params: Any) -> SubnetDetailV2:
        """One subnet; omit="neurons,conviction,hyperparameters" keeps it small: GET /v2/subnets/{netuid}/."""
        return cast(SubnetDetailV2, await self.get("/v2/subnets/{netuid}/", netuid=netuid, **params))

    async def subnet_history(self, netuid: int, **params: Any) -> SubnetHistoryV2:
        """One row per day, the last 365 by default (days=, date_from=, date_to=): GET /v2/subnets/{netuid}/history/."""
        return cast(SubnetHistoryV2, await self.get("/v2/subnets/{netuid}/history/", netuid=netuid, **params))

    async def subnet_validators(self, netuid: int, **params: Any) -> SubnetValidators:
        """The validators of one subnet with their yields, paged: GET /v2/subnets/{netuid}/validators/."""
        return cast(SubnetValidators, await self.get("/v2/subnets/{netuid}/validators/", netuid=netuid, **params))

    async def subnet_candles(self, netuid: int, **params: Any) -> SubnetPriceHistory:
        """OHLCV candles in TAO per alpha (resolution=, limit=, from_=, to=): GET /subnet-price-history/."""
        return cast(SubnetPriceHistory, await self.get("/subnet-price-history/", netuid=netuid, **params))

    async def tao_price(self, **params: Any) -> PriceHistory:
        """Daily TAO price in USD or EUR (currency=, limit=): GET /price-history/."""
        return cast(PriceHistory, await self.get("/price-history/", **params))

    async def validators(self, **params: Any) -> ValidatorList:
        """Every validator with 1,000 TAO delegated or more (sort_by=, sort_dir=): GET /v2/validators/."""
        return cast(ValidatorList, await self.get("/v2/validators/", **params))

    async def validator(self, hotkey: str, **params: Any) -> ValidatorDetailV2:
        """One validator by hotkey, coldkey or a coldkey it was swapped from: GET /v2/validators/{hotkey}/."""
        return cast(ValidatorDetailV2, await self.get("/v2/validators/{hotkey}/", hotkey=hotkey, **params))

    async def validator_history(self, hotkey: str, **params: Any) -> ValidatorHistory:
        """A validator's daily stake, the last 365 days by default: GET /v2/validators/{hotkey}/history/."""
        return cast(ValidatorHistory, await self.get("/v2/validators/{hotkey}/history/", hotkey=hotkey, **params))

    async def metagraph(self, netuid: int, **params: Any) -> Metagraph:
        """Every neuron of one subnet, unpaginated: GET /metagraph/{netuid}/."""
        return cast(Metagraph, await self.get("/metagraph/{netuid}/", netuid=netuid, **params))

    async def trades(self, **params: Any) -> PaginatedTrade:
        """One page of stake legs, newest first; paginate("/trades/") walks the cursor: GET /trades/."""
        return cast(PaginatedTrade, await self.get("/trades/", **params))

    async def portfolio(self, coldkey: str, **params: Any) -> PortfolioBalance:
        """A coldkey's balance per day, amounts in rao: GET /portfolio-balance/."""
        return cast(PortfolioBalance, await self.get("/portfolio-balance/", account=coldkey, **params))

    async def portfolio_pnl(self, coldkey: str, **params: Any) -> PortfolioPnlApy:
        """A coldkey's APY and realized and unrealized PnL: GET /portfolio-pnl-apy/."""
        return cast(PortfolioPnlApy, await self.get("/portfolio-pnl-apy/", account=coldkey, **params))

    async def ledger(self, coldkey: str, **params: Any) -> AccountLedger:
        """One page of a coldkey's TAO and alpha movements, newest first: GET /v1/account-ledger/."""
        return cast(AccountLedger, await self.get("/v1/account-ledger/", account=coldkey, **params))

    async def transactions(self, coldkey: str, **params: Any) -> AccountTransactions:
        """A coldkey's stake operations and TAO transfers, two lists paged by limit and offset: GET /account-transactions/."""
        return cast(AccountTransactions, await self.get("/account-transactions/", account=coldkey, **params))

    async def search(self, q: str, **params: Any) -> SearchResults:
        """Blocks, extrinsics, subnets, validators and accounts matching q: GET /search/."""
        return cast(SearchResults, await self.get("/search/", q=q, **params))

    async def network_stats(self, **params: Any) -> NetworkStats:
        """The network's TAO split on one day, the latest by default: GET /network-stats/."""
        return cast(NetworkStats, await self.get("/network-stats/", **params))
