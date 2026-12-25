from __future__ import annotations

import email.utils
import math
import re
import sys
import threading
import time
import warnings
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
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

__version__ = "0.6.0"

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


def _seconds(value: str | float) -> float | None:
    try:
        seconds = float(value)
    except (ValueError, OverflowError):
        return None
    return max(0.0, seconds) if math.isfinite(seconds) else None


def _retry_after(response: httpx.Response, detail: Any) -> float | None:
    header = response.headers.get("retry-after")
    if header:
        seconds = _seconds(header)
        if seconds is not None:
            return seconds
        try:
            return max(0.0, email.utils.parsedate_to_datetime(header).timestamp() - time.time())
        except (TypeError, ValueError):
            pass
    value = detail.get("retry_after") if isinstance(detail, dict) else None
    return _seconds(value) if isinstance(value, (int, float)) else None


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


def _json(response: httpx.Response) -> Any:
    try:
        return response.json()
    except ValueError as exc:
        raise TaoswapError(response.status_code, "INVALID_JSON", "the answer is not JSON", None, str(response.request.url)) from exc


class _PausedTooLong(Exception):
    """Raised by a pacer's slot when the pause a 429 set outlasts the caller's longest wait."""

    def __init__(self, paused: float) -> None:
        super().__init__(f"paused for {paused:.1f} more seconds")
        self.paused = paused


class _Pacing:
    """The schedule both pacers keep: request starts at least 1 / requests_per_second apart, and the pause 429s set."""

    def __init__(self, requests_per_second: float, max_in_flight: int, lock: AbstractContextManager[object]) -> None:
        if requests_per_second <= 0 or max_in_flight < 1:
            raise ValueError("requests_per_second and max_in_flight must be positive")
        self._interval = 1.0 / requests_per_second
        self._lock = lock
        self._next_start = 0.0
        self._paused_until = 0.0
        self._streak = 0

    def _time(self) -> float:
        raise NotImplementedError

    def paused_for(self) -> float:
        """How long the current pause still holds every request, in seconds."""
        with self._lock:
            return max(0.0, self._paused_until - self._time())

    def rate_limited(self, server_wait: float, max_wait: float) -> float:
        """Records a 429 and holds every request for the server's wait, doubled for each 429 in a row and capped at max_wait.

        A server wait above max_wait is held whole. Answers to requests already in flight during a pause do not lengthen the streak.
        """
        with self._lock:
            now = self._time()
            # A success can end the streak within a pause: the next 429 starts one.
            if now >= self._paused_until or self._streak == 0:
                self._streak += 1
            wait = server_wait if server_wait > max_wait else min(server_wait * 2.0 ** min(self._streak - 1, 30), max_wait)
            self._paused_until = max(self._paused_until, now + wait)
            return wait

    def succeeded(self) -> None:
        """A successful answer ends the streak of 429s."""
        with self._lock:
            self._streak = 0

    def _start_in(self, max_pause: float) -> float:
        """0 for the request that takes the start due now, else the seconds left until it; _PausedTooLong past max_pause."""
        with self._lock:
            now = self._time()
            if self._paused_until - now > max_pause:
                raise _PausedTooLong(self._paused_until - now)
            due = max(self._next_start, self._paused_until)
            if due > now:
                return due - now
            self._next_start = now + self._interval
            return 0.0


class _Pacer(_Pacing):
    """Spaces request starts at least 1 / requests_per_second apart, caps how many run at once and holds them all after a 429."""

    def __init__(self, requests_per_second: float, max_in_flight: int) -> None:
        super().__init__(requests_per_second, max_in_flight, threading.Lock())
        self._slots = threading.BoundedSemaphore(max_in_flight)
        self._turn = threading.Lock()

    def _time(self) -> float:
        return _now()

    @contextmanager
    def slot(self, max_pause: float = math.inf) -> Iterator[None]:
        """Waits for this request's turn, or raises _PausedTooLong once a pause would hold it longer than max_pause."""
        with self._slots:
            # One at a time waits for the next start, and takes it on waking: a 429 seen meanwhile moves it.
            with self._turn:
                while wait := self._start_in(max_pause):
                    _sleep(wait)
            yield


def _query_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (list, tuple, set)):
        return ",".join(_query_value(item) for item in value)
    return str(value)


class _Walk:
    """The decisions of a page walk, shared by both clients' paginate: the next page's query, the rows to yield, the end."""

    def __init__(
        self, path: str, list_key: str | None, max_items: int | None, max_pages: int | None, allow_truncated: bool, params: dict[str, Any]
    ) -> None:
        self._offset_paged = path in _OFFSET_PAGED
        if self._offset_paged and list_key is None:
            raise ValueError(f"{path} answers two lists: pass list_key='transfers' or list_key='stake_transfers'")
        self._key = list_key or "results"
        self._max_items = max_items
        self._max_pages = max_pages
        self._page_cap = _DEFAULT_MAX_PAGES if max_pages is None else max_pages
        self._allow_truncated = allow_truncated
        self.query = dict(params)
        self._seen: set[str] = set()
        self._url = ""
        self._rows_before: int | None = None
        self._count = self._pages = self._full_page = 0
        self._done = False

    def next_page(self, url: str) -> bool:
        """Whether to request `url`, the next page. Raises PAGE_LIMIT past the default page cap, PAGINATION_STALLED on a page read."""
        if self._done:
            return False
        if self._pages >= self._page_cap:
            if self._max_pages is not None:
                return False
            message = f"{self._page_cap} pages read and more remain: pass max_pages to read further"
            raise TaoswapError(0, "PAGE_LIMIT", message, {"pages": self._pages, "rows": self._count}, url)
        if url in self._seen:
            raise TaoswapError(0, "PAGINATION_STALLED", "the API pointed back to a page already read", {"rows": self._count}, url)
        self._seen.add(url)
        self._url = url
        return True

    def rows(self, body: Any) -> Iterator[Any]:
        """Yields the rows of the page's answer within max_items, then moves the query to the next page or ends the walk."""
        self._pages += 1
        items = body.get(self._key) if isinstance(body, dict) else None
        if not isinstance(items, list):
            raise TypeError(f"GET {self._url} answers no {self._key!r} list: pass list_key")
        for item in items:
            if self._max_items is not None and self._count >= self._max_items:
                break
            self._count += 1
            yield item
        self._done = (self._max_items is not None and self._count >= self._max_items) or not self._advance(body, items)

    def _advance(self, body: Any, items: list[Any]) -> bool:
        """Sets the next page's query, or returns False at the end; raises LIST_TRUNCATED when the depth cap ended the walk first."""
        if self._offset_paged:
            # The server may serve fewer rows than `limit` asks: step by the rows received, and end on an empty page or a short one.
            if not items or len(items) < self._full_page:
                return False
            self._full_page = len(items)
            offset = int(self.query.get("offset", 0)) + len(items)
            if offset > _MAX_OFFSET:
                if self._allow_truncated:
                    return False
                raise _truncated(self._url, self._count, None)
            self.query["offset"] = offset
            return True
        # A list inside a larger answer has an envelope of its own, such as `delegators_pagination`.
        pagination = body.get(f"{self._key}_pagination") or body.get("pagination") or {}
        if "next_cursor" in pagination:
            # A cursor reads at any depth, so the page without a next one is the last.
            self.query["after"] = pagination["next_cursor"]
            self.query.pop("page", None)
            return bool(pagination["next_cursor"])
        if self._rows_before is None:
            size = pagination.get("page_size") or len(items)
            self._rows_before = 0 if "before" in self.query else (int(pagination.get("page") or 1) - 1) * int(size)
        next_before = pagination.get("next_before")
        if next_before and (pagination.get("has_next") or pagination.get("truncated")):
            self.query["before"] = next_before
            self.query.pop("page", None)
            return True
        if pagination.get("has_next") and items:
            self.query["page"] = int(pagination.get("page") or self.query.get("page") or 1) + 1
            return True
        if not self._allow_truncated and _cut(pagination, self._rows_before + self._count, len(items)):
            raise _truncated(self._url, self._count, _int(pagination.get("total_count")))
        return False


class _BaseClient:
    """What Taoswap and AsyncTaoswap share: options, paths and URLs, and the decision on each answer."""

    _http: httpx.Client | httpx.AsyncClient
    _pacer: _Pacing

    def __init__(
        self,
        base_url: str,
        timeout: float,
        max_retries: int,
        max_retry_wait: float,
        on_deprecation: Callable[[dict[str, str | None]], None] | None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._timeout = timeout
        self._max_retries = max_retries
        self._max_retry_wait = max_retry_wait
        self._on_deprecation = on_deprecation or _warn_deprecation
        self._deprecated_paths: set[str] = set()

    def _http_options(self, user_agent: str | None) -> dict[str, Any]:
        agent = f"taoswap/{__version__} (pypi; +{_REPOSITORY})"
        return {
            "base_url": self.base_url,
            "headers": {"Accept": "application/json", "User-Agent": f"{user_agent} {agent}" if user_agent else agent},
            "timeout": self._timeout,
            # Following a redirect would let an answer from another host pass for the API's.
            "follow_redirects": False,
        }

    def url(self, path: str, **params: Any) -> str:
        """The exact URL `get` would call, for logs and for code written elsewhere."""
        resolved, query = self._prepare(path, params)
        return self._url(resolved, query)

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

    def _refuse_while_held(self, path: str, query: dict[str, str]) -> None:
        held = self._pacer.paused_for()
        # A Retry-After longer than this client waits: refuse here rather than spend the address's refusals.
        if held > self._max_retry_wait:
            raise self._held(held, path, query)

    def _held(self, paused: float, path: str, query: dict[str, str]) -> TaoswapError:
        """A request refused because a 429 holds the client longer than it waits."""
        seconds = math.ceil(paused)
        message = f"the API asked this client to wait {seconds} more seconds, so the request was not sent"
        return TaoswapError(0, "RATE_LIMITED", message, None, self._url(path, query), float(seconds))

    def _timed_out(self, path: str, query: dict[str, str]) -> TaoswapError:
        return TaoswapError(0, "TIMEOUT", f"no answer within {self._timeout} seconds", None, self._url(path, query))

    def _network_retry(self, error: Exception, attempt: int, path: str, query: dict[str, str]) -> float:
        """The wait before retrying a network failure, or NETWORK_ERROR once the retries are spent."""
        if attempt >= self._max_retries:
            raise TaoswapError(0, "NETWORK_ERROR", str(error) or type(error).__name__, None, self._url(path, query)) from error
        return 2.0**attempt

    def _retry_wait(self, response: httpx.Response, attempt: int) -> float | None:
        """None for a success; else the seconds to wait before the next attempt, or the answer's error raised when none follows."""
        if 300 <= response.status_code < 400:
            raise _redirected(response)
        if response.is_success:
            self._pacer.succeeded()
            return None
        error = _error_from(response)
        if error.status == 429:
            # Every 429 holds the whole client, even when this request gives up, so a caller that logs and goes on stays paced.
            server_wait = max(1.0, error.retry_after if error.retry_after is not None else 1.0)
            self._pacer.rate_limited(server_wait, self._max_retry_wait)
            if server_wait > self._max_retry_wait or attempt >= self._max_retries:
                raise error
            return 0.0  # the pause the pacer now holds spaces the retry
        # QUERY_TIMEOUT is the API's own 503: the same query would time out again.
        if attempt < self._max_retries and error.status in (502, 503, 504) and error.code != "QUERY_TIMEOUT":
            return 2.0**attempt
        raise error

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


class Taoswap(_BaseClient):
    """Client for https://api.taoswap.org: plain dicts as served, typed from the schema, paced, with Retry-After honoured. No API key."""

    _http: httpx.Client
    _pacer: _Pacer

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
        super().__init__(base_url, timeout, max_retries, max_retry_wait, on_deprecation)
        self._http = httpx.Client(transport=transport, **self._http_options(user_agent))
        self._pacer = _Pacer(requests_per_second, max_in_flight)

    def __enter__(self) -> Taoswap:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def get(self, path: str, **params: Any) -> Any:
        """GET one operation and return its JSON. `{name}` placeholders in the path take the parameter of that name."""
        resolved, query = self._prepare(path, params)
        return _json(self._send(resolved, query))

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
        """Yield each row of the answer's list, walking its cursor where it has one (`after`, or `before` on /trades/), else `page`,
        or `offset` on /account-transactions/.

        Once every reachable row is yielded, raises TaoswapError `LIST_TRUNCATED` when the API's depth cap ended the walk
        before the list did, unless `allow_truncated`. Without `max_pages`, a walk past 1000 pages raises `PAGE_LIMIT`.
        """
        walk = _Walk(path, list_key, max_items, max_pages, allow_truncated, params)
        while walk.next_page(self.url(path, **walk.query)):
            yield from walk.rows(self.get(path, **walk.query))

    def _send(self, path: str, query: dict[str, str]) -> httpx.Response:
        attempt = 0
        while True:
            self._refuse_while_held(path, query)
            try:
                with self._pacer.slot(self._max_retry_wait):
                    response = self._http.get(path, params=query)
            except _PausedTooLong as exc:
                raise self._held(exc.paused, path, query) from None
            except httpx.TimeoutException as exc:
                raise self._timed_out(path, query) from exc
            except _RETRIED as exc:
                _sleep(self._network_retry(exc, attempt, path, query))
                attempt += 1
                continue
            wait = self._retry_wait(response, attempt)
            if wait is None:
                self._check_deprecation(response)
                return response
            if wait:
                _sleep(wait)
            attempt += 1

    # The operations of openapi/manifest.json, one method each: names follow the MCP tools of taoswap-mcp.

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
    # The caller's own line, however many methods of this package stand before it.
    frame, level = sys._getframe(), 1
    while frame.f_back and str(frame.f_globals.get("__name__")).startswith("taoswap."):
        frame, level = frame.f_back, level + 1
    # The query names whose account was asked for, which a log has no use for: a callback gets it whole.
    path = str(notice["url"]).partition("?")[0]
    warnings.warn(f"{path} is deprecated{sunset}. See https://api.taoswap.org/changelog/", FutureWarning, stacklevel=level)
