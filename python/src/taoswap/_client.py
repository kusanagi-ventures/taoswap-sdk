from __future__ import annotations

import email.utils
import math
import re
import threading
import time
import warnings
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any, cast
from urllib.parse import quote

import httpx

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

__version__ = "0.2.0"

DEFAULT_BASE_URL = "https://api.taoswap.org"
_REPOSITORY = "https://github.com/kusanagi-ventures/taoswap-sdk"
_PLACEHOLDER = re.compile(r"\{(\w+)\}")
# The API serves no page that starts past this offset.
_MAX_OFFSET = 10_000
# Paged with limit and offset, two lists at once, instead of page.
_OFFSET_PAGED = frozenset({"/account-transactions/"})
_DEFAULT_MAX_PAGES = 1000
_RETRIED = (httpx.NetworkError, httpx.RemoteProtocolError, httpx.ProxyError)

# Indirection so tests can drive the clock.
_now = time.monotonic
_sleep = time.sleep


class TaoswapError(Exception):
    """An error the API, the proxy in front of it or the client raised, with the URL concerned.

    `status` is 0 when no HTTP answer explains it: a network failure, a timeout, or a list the API cuts short.
    """

    def __init__(self, status: int, code: str, message: str, detail: Any, url: str, retry_after: float | None = None) -> None:
        super().__init__(f"{code} ({status}) on GET {url}: {message}" if status else f"{code} on GET {url}: {message}")
        self.status = status
        self.code = code
        self.message = message
        self.detail = detail
        self.url = url
        self.retry_after = retry_after

    @property
    def replacement(self) -> str | None:
        """The successor path a removed operation names in its 410 answer, when it has one."""
        value = self.detail.get("replacement") if isinstance(self.detail, dict) else None
        return value if isinstance(value, str) else None


def _retry_after(response: httpx.Response, detail: Any) -> float | None:
    header = response.headers.get("retry-after")
    if header:
        try:
            return max(0.0, float(header))
        except ValueError:
            try:
                return max(0.0, email.utils.parsedate_to_datetime(header).timestamp() - time.time())
            except (TypeError, ValueError):
                pass
    value = detail.get("retry_after") if isinstance(detail, dict) else None
    return max(0.0, float(value)) if isinstance(value, (int, float)) else None


def _error_from(response: httpx.Response) -> TaoswapError:
    try:
        body = response.json()
    except ValueError:
        body = None
    body = body if isinstance(body, dict) else {}
    raw_code, raw_message = body.get("code"), body.get("message")
    code = raw_code if isinstance(raw_code, str) else f"HTTP_{response.status_code}"
    message = raw_message if isinstance(raw_message, str) else response.reason_phrase or "no JSON error body"
    detail = body.get("detail")
    return TaoswapError(response.status_code, code, message, detail, str(response.request.url), _retry_after(response, detail))


def _redirected(response: httpx.Response) -> TaoswapError:
    message = "the API answered with a redirect, which this client does not follow"
    detail = {"location": response.headers.get("location")}
    return TaoswapError(response.status_code, "REDIRECTED", message, detail, str(response.request.url))


class _PausedTooLong(Exception):
    """Raised by _Pacer.slot when the pause a 429 set outlasts the caller's longest wait."""

    def __init__(self, paused: float) -> None:
        super().__init__(f"paused for {paused:.1f} more seconds")
        self.paused = paused


class _Pacer:
    """Spaces request starts at least 1 / requests_per_second apart, caps how many run at once and holds them all after a 429."""

    def __init__(self, requests_per_second: float, max_in_flight: int) -> None:
        if requests_per_second <= 0 or max_in_flight < 1:
            raise ValueError("requests_per_second and max_in_flight must be positive")
        self._interval = 1.0 / requests_per_second
        self._slots = threading.BoundedSemaphore(max_in_flight)
        self._lock = threading.Lock()
        self._next_start = 0.0
        self._paused_until = 0.0
        self._streak = 0

    def paused_for(self) -> float:
        """How long the current pause still holds every request, in seconds."""
        with self._lock:
            return max(0.0, self._paused_until - _now())

    def rate_limited(self, server_wait: float, max_wait: float) -> float:
        """Records a 429 and holds every request for the server's wait, doubled for each 429 in a row and capped at max_wait.

        A server wait above max_wait is held whole. Answers to requests already in flight during a pause do not lengthen the streak.
        """
        with self._lock:
            now = _now()
            if now >= self._paused_until:
                self._streak += 1
            wait = server_wait if server_wait > max_wait else min(server_wait * 2.0 ** min(self._streak - 1, 30), max_wait)
            self._paused_until = max(self._paused_until, now + wait)
            return wait

    def succeeded(self) -> None:
        """A successful answer ends the streak of 429s."""
        with self._lock:
            self._streak = 0

    @contextmanager
    def slot(self, max_pause: float = math.inf) -> Iterator[None]:
        """Waits for this request's turn, or raises _PausedTooLong once a pause would hold it longer than max_pause."""
        with self._slots:
            while True:
                with self._lock:
                    now = _now()
                    if self._paused_until - now > max_pause:
                        raise _PausedTooLong(self._paused_until - now)
                    start = max(now, self._next_start, self._paused_until)
                    self._next_start = start + self._interval
                if start > now:
                    _sleep(start - now)
                with self._lock:
                    # A 429 seen by another thread while this one slept moves the pause: take a later slot.
                    if _now() >= self._paused_until:
                        break
            yield


def _query_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (list, tuple, set)):
        return ",".join(str(item) for item in value)
    return str(value)


class Taoswap:
    """Client for https://api.taoswap.org: plain dicts as served, typed from the schema, paced, with Retry-After honoured. No API key."""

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
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        agent = f"taoswap/{__version__} (pypi; +{_REPOSITORY})"
        self.base_url = base_url.rstrip("/")
        self._http = httpx.Client(
            base_url=self.base_url,
            headers={"Accept": "application/json", "User-Agent": f"{user_agent} {agent}" if user_agent else agent},
            timeout=timeout,
            transport=transport,
            # Following a redirect would let an answer from another host pass for the API's.
            follow_redirects=False,
        )
        self._pacer = _Pacer(requests_per_second, max_in_flight)
        self._timeout = timeout
        self._max_retries = max_retries
        self._max_retry_wait = max_retry_wait
        self._on_deprecation = on_deprecation or _warn_deprecation
        self._deprecated_paths: set[str] = set()

    def __enter__(self) -> Taoswap:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def get(self, path: str, **params: Any) -> Any:
        """GET one operation and return its JSON. `{name}` placeholders in the path take the parameter of that name."""
        resolved, query = self._prepare(path, params)
        response = self._send(resolved, query)
        try:
            return response.json()
        except ValueError as exc:
            raise TaoswapError(response.status_code, "INVALID_JSON", "the answer is not JSON", None, str(response.request.url)) from exc

    def url(self, path: str, **params: Any) -> str:
        """The exact URL `get` would call, for logs and for code written elsewhere."""
        resolved, query = self._prepare(path, params)
        return self._url(resolved, query)

    def paginate(
        self,
        path: str,
        *,
        list_key: str | None = None,
        max_items: int | None = None,
        max_pages: int | None = None,
        allow_truncated: bool = False,
        **params: Any,
    ) -> Iterator[Any]:
        """Yield each row of the answer's list, walking `page`, the /trades/ `before` cursor, or `offset` on /account-transactions/.

        Once every reachable row is yielded, raises TaoswapError `LIST_TRUNCATED` when the API's depth cap ended the walk
        before the list did, unless `allow_truncated`. Without `max_pages`, a walk past 1000 pages raises `PAGE_LIMIT`.
        """
        offset_paged = path in _OFFSET_PAGED
        if offset_paged and list_key is None:
            raise ValueError(f"{path} answers two lists: pass list_key='transfers' or list_key='stake_transfers'")
        key = list_key or "results"
        page_cap = _DEFAULT_MAX_PAGES if max_pages is None else max_pages
        query = dict(params)
        seen: set[str] = set()
        rows_before: int | None = None
        count = pages = full_page = 0
        while True:
            url = self.url(path, **query)
            if pages >= page_cap:
                if max_pages is not None:
                    return
                message = f"{page_cap} pages read and more remain: pass max_pages to read further"
                raise TaoswapError(0, "PAGE_LIMIT", message, {"pages": pages, "rows": count}, url)
            if url in seen:
                raise TaoswapError(0, "PAGINATION_STALLED", "the API pointed back to a page already read", {"rows": count}, url)
            seen.add(url)
            body = self.get(path, **query)
            pages += 1
            items = body.get(key) if isinstance(body, dict) else None
            if not isinstance(items, list):
                raise TypeError(f"GET {url} answers no {key!r} list: pass list_key")
            for item in items:
                if max_items is not None and count >= max_items:
                    return
                count += 1
                yield item
            if max_items is not None and count >= max_items:
                return
            if offset_paged:
                # The server may serve fewer rows than `limit` asks: step by the rows received, and end on an empty page or a short one.
                if not items or len(items) < full_page:
                    return
                full_page = len(items)
                offset = int(query.get("offset", 0)) + len(items)
                if offset > _MAX_OFFSET:
                    if allow_truncated:
                        return
                    raise _truncated(url, count, None)
                query["offset"] = offset
                continue
            pagination = body.get("pagination") or {}
            if rows_before is None:
                size = pagination.get("page_size") or len(items)
                rows_before = 0 if "before" in query else (int(pagination.get("page") or 1) - 1) * int(size)
            next_before = pagination.get("next_before")
            if next_before and (pagination.get("has_next") or pagination.get("truncated")):
                query["before"] = next_before
                query.pop("page", None)
                continue
            if pagination.get("has_next") and items:
                query["page"] = int(pagination.get("page") or query.get("page") or 1) + 1
                continue
            if not allow_truncated and _cut(pagination, rows_before + count, len(items)):
                total = pagination.get("total_count")
                raise _truncated(url, count, _int(total))
            return

    def _prepare(self, path: str, params: dict[str, Any]) -> tuple[str, dict[str, str]]:
        if not path.startswith("/") or path.startswith("//") or "?" in path or "#" in path:
            raise ValueError(f'expected a path starting with one "/" and no query, got {path!r}')
        # A trailing underscore spells a Python keyword: from_="2026-01-01" sends from=2026-01-01.
        values = {name[:-1] if name.endswith("_") else name: value for name, value in params.items()}

        def fill(match: re.Match[str]) -> str:
            value = values.pop(match.group(1), None)
            if value is None or value == "":
                raise ValueError(f"{path} needs the {match.group(1)} parameter")
            # A URL resolves "." and ".." as path segments, which would leave the operation.
            if str(value) in (".", ".."):
                raise ValueError(f'{path} takes no "{value}" as {match.group(1)}')
            return quote(str(value), safe="")

        resolved = _PLACEHOLDER.sub(fill, path)
        if not resolved.endswith("/"):
            resolved += "/"
        return resolved, {name: _query_value(value) for name, value in values.items() if value is not None}

    def _url(self, path: str, query: dict[str, str]) -> str:
        return str(self._http.build_request("GET", path, params=query).url)

    def _send(self, path: str, query: dict[str, str]) -> httpx.Response:
        attempt = 0
        while True:
            held = self._pacer.paused_for()
            # A Retry-After longer than this client waits: refuse here rather than spend the address's refusals.
            if held > self._max_retry_wait:
                raise self._held(held, path, query)
            try:
                with self._pacer.slot(self._max_retry_wait):
                    response = self._http.get(path, params=query)
            except _PausedTooLong as exc:
                raise self._held(exc.paused, path, query) from None
            except httpx.TimeoutException as exc:
                raise TaoswapError(0, "TIMEOUT", f"no answer within {self._timeout} seconds", None, self._url(path, query)) from exc
            except _RETRIED as exc:
                if attempt >= self._max_retries:
                    raise TaoswapError(0, "NETWORK_ERROR", str(exc) or type(exc).__name__, None, self._url(path, query)) from exc
                _sleep(2.0**attempt)
                attempt += 1
                continue
            if 300 <= response.status_code < 400:
                raise _redirected(response)
            if response.is_success:
                self._pacer.succeeded()
                self._check_deprecation(response)
                return response
            error = _error_from(response)
            if error.status == 429:
                # Every 429 holds the whole client, even when this request gives up, so a caller that logs and goes on stays paced.
                server_wait = max(1.0, error.retry_after if error.retry_after is not None else 1.0)
                self._pacer.rate_limited(server_wait, self._max_retry_wait)
                if server_wait > self._max_retry_wait or attempt >= self._max_retries:
                    raise error
                attempt += 1
                continue
            wait = self._retry_delay(error, attempt)
            if wait is None:
                raise error
            _sleep(wait)
            attempt += 1

    def _held(self, paused: float, path: str, query: dict[str, str]) -> TaoswapError:
        """A request refused because a 429 holds the client longer than it waits."""
        seconds = math.ceil(paused)
        message = f"the API asked this client to wait {seconds} more seconds, so the request was not sent"
        return TaoswapError(0, "RATE_LIMITED", message, None, self._url(path, query), float(seconds))

    def _retry_delay(self, error: TaoswapError, attempt: int) -> float | None:
        if attempt >= self._max_retries:
            return None
        # QUERY_TIMEOUT is the API's own 503: the same query would time out again.
        if error.status in (502, 503, 504) and error.code != "QUERY_TIMEOUT":
            return 2.0**attempt
        return None

    def _check_deprecation(self, response: httpx.Response) -> None:
        deprecation = response.headers.get("deprecation")
        path = response.request.url.path
        if not deprecation or path in self._deprecated_paths:
            return
        self._deprecated_paths.add(path)
        notice = {
            "url": str(response.request.url),
            "deprecation": deprecation,
            "sunset": response.headers.get("sunset"),
            "link": response.headers.get("link"),
        }
        self._on_deprecation(notice)

    # The stable operations, one method each: names follow the MCP tools of taoswap-mcp.

    def subnets(self, **params: Any) -> SubnetListV2:
        """Every subnet, root included, in one answer: GET /v2/subnets/."""
        return cast(SubnetListV2, self.get("/v2/subnets/", **params))

    def subnet(self, netuid: int, **params: Any) -> SubnetDetailV2:
        """One subnet; omit="neurons,conviction,hyperparameters" keeps it small: GET /v2/subnets/{netuid}/."""
        return cast(SubnetDetailV2, self.get("/v2/subnets/{netuid}/", netuid=netuid, **params))

    def subnet_history(self, netuid: int, **params: Any) -> SubnetHistoryV2:
        """One row per day, the last 365 by default (days=, date_from=, date_to=): GET /v2/subnets/{netuid}/history/."""
        return cast(SubnetHistoryV2, self.get("/v2/subnets/{netuid}/history/", netuid=netuid, **params))

    def subnet_validators(self, netuid: int, **params: Any) -> SubnetValidators:
        """The validators of one subnet with their yields, paged: GET /v2/subnets/{netuid}/validators/."""
        return cast(SubnetValidators, self.get("/v2/subnets/{netuid}/validators/", netuid=netuid, **params))

    def subnet_candles(self, netuid: int, **params: Any) -> SubnetPriceHistory:
        """OHLCV candles in TAO per alpha (resolution=, limit=, from_=, to=): GET /subnet-price-history/."""
        return cast(SubnetPriceHistory, self.get("/subnet-price-history/", netuid=netuid, **params))

    def tao_price(self, **params: Any) -> PriceHistory:
        """Daily TAO price in USD or EUR (currency=, limit=): GET /price-history/."""
        return cast(PriceHistory, self.get("/price-history/", **params))

    def validators(self, **params: Any) -> ValidatorList:
        """Every validator with 1,000 TAO delegated or more (sort_by=, sort_dir=): GET /v2/validators/."""
        return cast(ValidatorList, self.get("/v2/validators/", **params))

    def validator(self, hotkey: str, **params: Any) -> ValidatorDetailV2:
        """One validator by hotkey, coldkey or a coldkey it was swapped from: GET /v2/validators/{hotkey}/."""
        return cast(ValidatorDetailV2, self.get("/v2/validators/{hotkey}/", hotkey=hotkey, **params))

    def validator_history(self, hotkey: str, **params: Any) -> ValidatorHistory:
        """A validator's daily stake, the last 365 days by default: GET /v2/validators/{hotkey}/history/."""
        return cast(ValidatorHistory, self.get("/v2/validators/{hotkey}/history/", hotkey=hotkey, **params))

    def metagraph(self, netuid: int, **params: Any) -> Metagraph:
        """Every neuron of one subnet, unpaginated: GET /metagraph/{netuid}/."""
        return cast(Metagraph, self.get("/metagraph/{netuid}/", netuid=netuid, **params))

    def trades(self, **params: Any) -> PaginatedTrade:
        """One page of stake legs, newest first; paginate("/trades/") walks the cursor: GET /trades/."""
        return cast(PaginatedTrade, self.get("/trades/", **params))

    def portfolio(self, coldkey: str, **params: Any) -> PortfolioBalance:
        """A coldkey's balance per day, amounts in rao: GET /portfolio-balance/."""
        return cast(PortfolioBalance, self.get("/portfolio-balance/", account=coldkey, **params))

    def portfolio_pnl(self, coldkey: str, **params: Any) -> PortfolioPnlApy:
        """A coldkey's APY and realized and unrealized PnL: GET /portfolio-pnl-apy/."""
        return cast(PortfolioPnlApy, self.get("/portfolio-pnl-apy/", account=coldkey, **params))

    def ledger(self, coldkey: str, **params: Any) -> AccountLedger:
        """One page of a coldkey's TAO and alpha movements, newest first: GET /v1/account-ledger/."""
        return cast(AccountLedger, self.get("/v1/account-ledger/", account=coldkey, **params))

    def transactions(self, coldkey: str, **params: Any) -> AccountTransactions:
        """A coldkey's stake operations and TAO transfers, two lists paged by limit and offset: GET /account-transactions/."""
        return cast(AccountTransactions, self.get("/account-transactions/", account=coldkey, **params))

    def search(self, q: str, **params: Any) -> SearchResults:
        """Blocks, extrinsics, subnets, validators and accounts matching q: GET /search/."""
        return cast(SearchResults, self.get("/search/", q=q, **params))

    def network_stats(self, **params: Any) -> NetworkStats:
        """The network's TAO split on one day, the latest by default: GET /network-stats/."""
        return cast(NetworkStats, self.get("/network-stats/", **params))


def _int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _cut(pagination: dict[str, Any], rows: int, last_page_rows: int) -> bool:
    """Whether a page walk that ran out of pages left rows behind the API's depth cap."""
    if "truncated" in pagination:
        return pagination["truncated"] is True
    total, reachable = _int(pagination.get("total_count")), _int(pagination.get("reachable_count"))
    expected = total if total is not None else reachable if reachable else None
    if expected is not None:
        return expected > rows
    page, size = _int(pagination.get("page")), _int(pagination.get("page_size"))
    # Without totals, a full last page at the depth cap may hide more rows.
    return page is not None and size is not None and size > 0 and last_page_rows >= size and page * size > _MAX_OFFSET


def _truncated(url: str, rows: int, total: int | None) -> TaoswapError:
    of = f" of {total:,}" if total is not None else ""
    message = (
        f"the API pages this list no deeper than offset {_MAX_OFFSET:,}, so the walk stopped after {rows:,}{of} rows: "
        "narrow it (a date range, one netuid, fewer kinds) or pass allow_truncated=True"
    )
    return TaoswapError(0, "LIST_TRUNCATED", message, {"rows": rows, "total_count": total}, url)


def _warn_deprecation(notice: dict[str, str | None]) -> None:
    sunset = f", and answers 410 from {notice['sunset']}" if notice.get("sunset") else ""
    warnings.warn(f"{notice['url']} is deprecated{sunset}. See https://api.taoswap.org/changelog/", FutureWarning, stacklevel=5)
