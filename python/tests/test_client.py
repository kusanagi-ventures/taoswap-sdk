from __future__ import annotations

import itertools
import json
import re
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx
import pytest

import taoswap
from taoswap import _client

Handler = Callable[[httpx.Request], httpx.Response]
ROOT = Path(__file__).resolve().parents[2]


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.slept = 0.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.slept += seconds
        self.now += seconds


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeClock]:
    fake = FakeClock()
    monkeypatch.setattr(_client, "_now", fake.monotonic)
    monkeypatch.setattr(_client, "_sleep", fake.sleep)
    yield fake


def make(handler: Handler, **options: Any) -> tuple[taoswap.Taoswap, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    options.setdefault("requests_per_second", 1000.0)
    return taoswap.Taoswap(transport=httpx.MockTransport(record), **options), seen


def envelope(code: str, message: str, detail: Any = None) -> dict[str, Any]:
    return {"error": True, "code": code, "message": message, "detail": detail}


def test_get_fills_the_path_and_query_and_names_itself() -> None:
    client, seen = make(lambda _: httpx.Response(200, json={"id": 64}), user_agent="my-bot/1.0")
    assert client.get("/v2/subnets/{netuid}/", netuid=64, omit="neurons", delegators=True, mechid=None) == {"id": 64}
    request = seen[0]
    assert str(request.url) == "https://api.taoswap.org/v2/subnets/64/?omit=neurons&delegators=true"
    assert (
        request.headers["user-agent"]
        == f"my-bot/1.0 taoswap/{taoswap.__version__} (pypi; +https://github.com/kusanagi-ventures/taoswap-sdk)"
    )
    assert request.headers["accept"] == "application/json"


def test_keyword_alias_lists_and_url() -> None:
    client, seen = make(lambda _: httpx.Response(200, json={}))
    client.subnet_candles(64, from_="2026-01-01", resolution="D")
    client.ledger("5Abc", kinds=["alpha_buy", "alpha_sell"])
    assert seen[0].url.params["from"] == "2026-01-01"
    assert seen[1].url.params["kinds"] == "alpha_buy,alpha_sell"
    assert client.url("/trades/", success=[True, False]) == "https://api.taoswap.org/trades/?success=true%2Cfalse"
    assert client.url("/search/", q="a b") == "https://api.taoswap.org/search/?q=a+b"
    with pytest.raises(ValueError, match="needs the netuid parameter"):
        client.get("/v2/subnets/{netuid}/")
    with pytest.raises(ValueError):
        client.get("https://example.com/")


def test_path_values_are_quoted_and_the_trailing_slash_added() -> None:
    client, seen = make(lambda _: httpx.Response(200, json={}))
    client.validator("5F/x?y#z")
    client.get("/v2/subnets/64")
    assert seen[0].url.raw_path == b"/v2/validators/5F%2Fx%3Fy%23z/"
    assert seen[1].url.path == "/v2/subnets/64/"
    with pytest.raises(ValueError, match="no query"):
        client.get("/search/?q=64")
    for dots in (".", ".."):
        with pytest.raises(ValueError, match="takes no"):
            client.validator(dots)
    assert len(seen) == 2, "no dot segment was sent"


def test_error_carries_code_message_detail_and_url() -> None:
    client, _ = make(lambda _: httpx.Response(400, json=envelope("VALIDATION_ERROR", "netuid is required", {"netuid": ["required"]})))
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.get("/subnet-price-history/")
    error = caught.value
    assert (error.status, error.code, error.message) == (400, "VALIDATION_ERROR", "netuid is required")
    assert error.detail == {"netuid": ["required"]}
    assert error.url == "https://api.taoswap.org/subnet-price-history/"
    assert str(error) == "VALIDATION_ERROR (400) on GET https://api.taoswap.org/subnet-price-history/: netuid is required"


def test_html_gateway_error_and_removed_operation() -> None:
    client, seen = make(lambda _: httpx.Response(502, text="<html>Bad Gateway</html>"), max_retries=0)
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.network_stats()
    assert (caught.value.code, caught.value.message, len(seen)) == ("HTTP_502", "Bad Gateway", 1)

    removed = envelope("ENDPOINT_REMOVED", "/old/ was removed.", {"replacement": "/v2/new/"})
    client, _ = make(lambda _: httpx.Response(410, json=removed))
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.get("/old/")
    assert caught.value.replacement == "/v2/new/"


def test_a_redirect_is_refused_instead_of_followed_to_another_host() -> None:
    elsewhere = "https://elsewhere.example/v2/subnets/"
    client, seen = make(lambda _: httpx.Response(301, headers={"location": elsewhere}))
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.subnets()
    assert (caught.value.code, caught.value.status, caught.value.detail) == ("REDIRECTED", 301, {"location": elsewhere})
    assert len(seen) == 1


def test_429_waits_retry_after_then_succeeds(clock: FakeClock) -> None:
    answers = iter(
        [httpx.Response(429, headers={"Retry-After": "2"}, json=envelope("RATE_LIMITED", "slow down")), httpx.Response(200, json={"ok": 1})]
    )
    client, seen = make(lambda _: next(answers))
    assert dict(client.network_stats()) == {"ok": 1}
    assert len(seen) == 2
    assert clock.slept >= 2.0


def test_429_never_retries_sooner_than_a_second(clock: FakeClock) -> None:
    answers = iter([httpx.Response(429, headers={"Retry-After": "0"}, json={}), httpx.Response(200, json={})])
    client, _ = make(lambda _: next(answers))
    client.network_stats()
    assert clock.slept >= 1.0


def test_429_asking_too_long_fails_at_once_and_retries_stop(clock: FakeClock) -> None:
    client, seen = make(lambda _: httpx.Response(429, json=envelope("RATE_LIMITED", "banned", {"retry_after": 3600})))
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.trades()
    assert (caught.value.retry_after, len(seen)) == (3600.0, 1)

    client, seen = make(lambda _: httpx.Response(429, headers={"Retry-After": "1"}, json={}), max_retries=2)
    with pytest.raises(taoswap.TaoswapError):
        client.trades()
    assert len(seen) == 3


def test_consecutive_429s_double_the_pause_until_a_success(clock: FakeClock) -> None:
    limited = httpx.Response(429, headers={"Retry-After": "1"}, json=envelope("RATE_LIMITED", "slow down"))
    answers = iter([limited, limited, httpx.Response(200, json={}), limited, httpx.Response(200, json={})])
    client, _ = make(lambda _: next(answers), max_retries=3)
    client.network_stats()
    assert clock.slept == pytest.approx(3.0, abs=0.01)
    client.network_stats()
    assert clock.slept == pytest.approx(4.0, abs=0.01)


def gaps(times: list[float]) -> list[float]:
    return [round(later - earlier, 3) for earlier, later in itertools.pairwise(times)]


def test_the_last_allowed_429_still_pauses_the_client(clock: FakeClock) -> None:
    answers = iter([httpx.Response(429, json={}), httpx.Response(429, json={}), httpx.Response(200, json={})])
    times: list[float] = []

    def handler(_: httpx.Request) -> httpx.Response:
        times.append(_client._now())
        return next(answers)

    client, _ = make(handler, max_retries=1)
    with pytest.raises(taoswap.TaoswapError):
        client.trades()
    client.trades()
    assert gaps(times) == [1.0, 2.0]


def test_sustained_refusals_stay_at_one_attempt_per_capped_wait(clock: FakeClock) -> None:
    times: list[float] = []

    def refuse(_: httpx.Request) -> httpx.Response:
        times.append(_client._now())
        return httpx.Response(429, json=envelope("RATE_LIMITED", "slow down"))

    client, _ = make(refuse, requests_per_second=4.0)
    for _ in range(40):
        with pytest.raises(taoswap.TaoswapError) as caught:
            client.trades()
        assert caught.value.status == 429, "every attempt reached the API: none was refused for want of a pause"
    between = gaps(times)
    assert between[:7] == [1.0, 2.0, 4.0, 8.0, 16.0, 32.0, 60.0]
    assert all(gap >= 60.0 for gap in between[6:]), "at most one attempt per max_retry_wait once the doubling reaches it"


def test_a_retry_after_above_the_maximum_fails_at_once_and_holds_the_client(clock: FakeClock) -> None:
    answers = iter(
        [httpx.Response(429, headers={"Retry-After": "3600"}, json=envelope("RATE_LIMITED", "banned")), httpx.Response(200, json={})]
    )
    times: list[float] = []

    def handler(_: httpx.Request) -> httpx.Response:
        times.append(_client._now())
        return next(answers)

    client, _ = make(handler)
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.trades()
    assert (caught.value.status, caught.value.retry_after) == (429, 3600.0)
    with pytest.raises(taoswap.TaoswapError) as held:
        client.trades()
    assert (held.value.status, held.value.code, held.value.retry_after) == (0, "RATE_LIMITED", 3600.0)
    assert len(times) == 1, "the held request was not sent"
    clock.sleep(3540.0)
    client.trades()
    assert gaps(times) == [3600.0]


def test_429s_of_requests_in_flight_together_count_once() -> None:
    barrier = threading.Barrier(4)

    def refuse(_: httpx.Request) -> httpx.Response:
        barrier.wait(timeout=5)
        return httpx.Response(429, headers={"Retry-After": "1"}, json={})

    def call(_: int) -> int:
        with pytest.raises(taoswap.TaoswapError) as caught:
            client.trades()
        return caught.value.status

    client, _ = make(refuse, max_retries=0)
    with ThreadPoolExecutor(4) as pool:
        assert list(pool.map(call, range(4))) == [429] * 4
    assert client._pacer._streak == 1
    assert client._pacer.paused_for() <= 1.0


def test_a_429_after_a_success_within_a_pause_holds_for_its_whole_wait(clock: FakeClock) -> None:
    client, _ = make(lambda _: httpx.Response(200, json={}))
    pacer, start = client._pacer, clock.now
    # Three requests out together: a 429 that asks for a second, a success, then a 429 that asks for ten.
    clock.now = start + 1.0
    pacer.rate_limited(1.0, 60.0)
    clock.now = start + 1.1
    pacer.succeeded()
    clock.now = start + 1.2
    assert pacer.rate_limited(10.0, 60.0) == 10.0
    assert clock.now + pacer.paused_for() == pytest.approx(start + 11.2)
    clock.now = start + 11.2
    assert pacer.rate_limited(10.0, 60.0) == 20.0, "the second in a row"


def test_a_long_retry_after_fails_the_request_already_waiting_for_its_turn() -> None:
    answers = iter(
        [httpx.Response(429, headers={"Retry-After": "2"}, json=envelope("RATE_LIMITED", "banned")), httpx.Response(200, json={})]
    )
    lock = threading.Lock()

    def handler(_: httpx.Request) -> httpx.Response:
        with lock:
            answer = next(answers)
        if answer.status_code == 429:
            time.sleep(0.1)  # long enough for the other request to wait for its turn, 0.25 s after this one
        return answer

    def call(_: int) -> str:
        try:
            client.trades()
        except taoswap.TaoswapError as error:
            return f"{error.status} {error.code}"
        return "sent"

    client, seen = make(handler, requests_per_second=4.0, max_retry_wait=0.1)
    started = time.monotonic()
    with ThreadPoolExecutor(2) as pool:
        outcomes = sorted(pool.map(call, range(2)))
    assert outcomes == ["0 RATE_LIMITED", "429 RATE_LIMITED"]
    assert len(seen) == 1, "the waiting request was not sent"
    assert time.monotonic() - started < 1.0, "it did not sleep through the API's 2 seconds"


def test_timeout_and_network_failures_raise_taoswap_errors_with_their_cause(clock: FakeClock) -> None:
    def timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=request)

    client, seen = make(timeout)
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.network_stats()
    assert (caught.value.status, caught.value.code, len(seen)) == (0, "TIMEOUT", 1)
    assert isinstance(caught.value.__cause__, httpx.ReadTimeout)

    def refused(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    client, seen = make(refused, max_retries=2)
    with pytest.raises(taoswap.TaoswapError) as caught:
        client.network_stats()
    assert (caught.value.code, caught.value.message, len(seen)) == ("NETWORK_ERROR", "connection refused", 3)
    assert isinstance(caught.value.__cause__, httpx.ConnectError)
    assert str(caught.value) == "NETWORK_ERROR on GET https://api.taoswap.org/network-stats/: connection refused"


def test_query_timeout_is_not_retried(clock: FakeClock) -> None:
    client, seen = make(lambda _: httpx.Response(503, json=envelope("QUERY_TIMEOUT", "Narrow the filters")))
    with pytest.raises(taoswap.TaoswapError):
        client.trades()
    assert len(seen) == 1


def test_pacing_spaces_request_starts_four_a_second_by_default(clock: FakeClock) -> None:
    client = taoswap.Taoswap(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={})))
    for _ in range(5):
        client.network_stats()
    assert clock.slept == pytest.approx(1.0)


def test_requests_in_flight_are_capped() -> None:
    lock = threading.Lock()
    state = {"now": 0, "peak": 0}

    def slow(_: httpx.Request) -> httpx.Response:
        with lock:
            state["now"] += 1
            state["peak"] = max(state["peak"], state["now"])
        time.sleep(0.02)
        with lock:
            state["now"] -= 1
        return httpx.Response(200, json={})

    client, _ = make(slow, max_in_flight=2)
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda _: client.network_stats(), range(8)))
    assert state["peak"] == 2


def test_paginate_walks_pages() -> None:
    pages = {
        "1": {"results": [1, 2], "pagination": {"page": 1, "has_next": True}},
        "2": {"results": [3, 4], "pagination": {"page": 2, "has_next": True}},
        "3": {"results": [5], "pagination": {"page": 3, "has_next": False}},
    }
    client, seen = make(lambda request: httpx.Response(200, json=pages[request.url.params.get("page", "1")]))
    assert list(client.paginate("/v1/account-ledger/", account="5Abc", page_size=2)) == [1, 2, 3, 4, 5]
    assert [request.url.params.get("page") for request in seen] == [None, "2", "3"]


def test_paginate_follows_the_trades_cursor_and_stops_at_max_items() -> None:
    def trades(request: httpx.Request) -> httpx.Response:
        before = request.url.params.get("before")
        block = int(before.split("-")[0]) if before else 100
        return httpx.Response(200, json={"results": [block, block - 1], "pagination": {"has_next": True, "next_before": f"{block - 1}-7"}})

    client, seen = make(trades)
    assert list(client.paginate("/trades/", netuid=64, page=1, max_items=5)) == [100, 99, 99, 98, 98]
    assert len(seen) == 3
    assert seen[2].url.params["before"] == "98-7"
    assert "page" not in seen[2].url.params


def cursor_paged() -> tuple[Handler, list[int]]:
    """Two rows a page as the API serves a list with a cursor: `after` names the last row read, and `page` is ignored beside it."""
    deposits = [5, 4, 3, 2, 1]
    calls: list[int] = []

    def serve(request: httpx.Request) -> httpx.Response:
        after = request.url.params.get("after")
        page = 1 if after else int(request.url.params.get("page", "1"))
        start = deposits.index(int(after)) + 1 if after else (page - 1) * 2
        rows = deposits[start : start + 2]
        cursor = str(rows[-1]) if start + 2 < len(deposits) else None
        calls.append(start)
        if len(calls) == 1:
            deposits.insert(0, 6)  # One more arrives once the first page is out, and moves every page number.
        paged = {"page": page, "page_size": 2, "total_count": 5, "has_next": cursor is not None, "next_cursor": cursor}
        if request.url.path.startswith("/v1/"):
            return httpx.Response(200, json={"results": rows, "pagination": paged})
        return httpx.Response(200, json={"delegators": rows, "delegators_pagination": paged})

    return serve, deposits


def test_paginate_follows_the_cursor_of_a_list_that_has_one() -> None:
    client, seen = make(cursor_paged()[0])
    deposits, validator = "/v1/beta-baskets/{hotkey}/deposits/", "/v2/validators/{hotkey}/"
    assert list(client.paginate(deposits, hotkey="5F", page=1, page_size=2)) == [5, 4, 3, 2, 1]
    asked = [(request.url.params.get("after"), request.url.params.get("page")) for request in seen]
    assert asked == [(None, "1"), ("4", None), ("2", None)]
    # A total that moved meanwhile cuts nothing, and the list's own envelope is read.
    assert list(client.paginate(validator, list_key="delegators", hotkey="5F", page_size=2)) == [6, 5, 4, 3, 2, 1]
    assert list(client.paginate(deposits, hotkey="5F", after="4", max_items=3)) == [3, 2, 1]


def test_paginate_raises_once_the_depth_cap_ends_the_walk() -> None:
    def ledger(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params.get("page", "1"))
        pagination = {"page": page, "page_size": 2, "total_count": 7, "reachable_count": 4, "has_next": page < 2}
        return httpx.Response(200, json={"results": [page * 10, page * 10 + 1], "pagination": pagination})

    client, _ = make(ledger)
    rows: list[int] = []
    with pytest.raises(taoswap.TaoswapError) as caught:
        rows.extend(client.paginate("/v1/account-ledger/", account="5Abc", page_size=2))
    assert rows == [10, 11, 20, 21]
    assert caught.value.code == "LIST_TRUNCATED"
    assert "after 4 of 7 rows" in caught.value.message
    assert list(client.paginate("/v1/account-ledger/", account="5Abc", allow_truncated=True)) == [10, 11, 20, 21]


def test_paginate_flags_a_full_last_page_at_the_cap_without_totals() -> None:
    pagination = {"page": 101, "page_size": 100, "total_count": None, "has_next": False}
    client, _ = make(lambda _: httpx.Response(200, json={"results": list(range(100)), "pagination": pagination}))
    with pytest.raises(taoswap.TaoswapError, match="LIST_TRUNCATED"):
        list(client.paginate("/v1/account-ledger/", account="5Abc", page=101, page_size=100))


def test_paginate_caps_pages_and_stops_on_a_repeated_cursor(monkeypatch: pytest.MonkeyPatch) -> None:
    def endless(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params.get("page", "1"))
        return httpx.Response(200, json={"results": [page], "pagination": {"page": page, "has_next": True}})

    client, _ = make(endless)
    assert list(client.paginate("/v2/subnets/{netuid}/validators/", netuid=64, max_pages=3)) == [1, 2, 3]
    monkeypatch.setattr(_client, "_DEFAULT_MAX_PAGES", 3)
    with pytest.raises(taoswap.TaoswapError, match="PAGE_LIMIT"):
        list(client.paginate("/v2/subnets/{netuid}/validators/", netuid=64))

    stuck = {"results": [1], "pagination": {"has_next": True, "truncated": False, "next_before": "100-1"}}
    client, seen = make(lambda _: httpx.Response(200, json=stuck))
    with pytest.raises(taoswap.TaoswapError, match="PAGINATION_STALLED"):
        list(client.paginate("/trades/"))
    assert len(seen) == 2


def test_paginate_walks_one_list_of_account_transactions() -> None:
    def transactions(request: httpx.Request) -> httpx.Response:
        offset, limit = int(request.url.params.get("offset", "0")), int(request.url.params["limit"])
        rows = list(range(offset, min(offset + limit, 5)))
        return httpx.Response(200, json={"stake_transfers": [], "transfers": rows})

    client, seen = make(transactions)
    with pytest.raises(ValueError, match="list_key"):
        list(client.paginate("/account-transactions/", account="5Abc"))
    assert list(client.paginate("/account-transactions/", list_key="transfers", account="5Abc", limit=2)) == [0, 1, 2, 3, 4]
    assert [request.url.params.get("offset") for request in seen] == [None, "2", "4"]

    def capped(total: int) -> Handler:
        def serve(request: httpx.Request) -> httpx.Response:
            offset, served = int(request.url.params.get("offset", "0")), min(int(request.url.params["limit"]), 3)
            return httpx.Response(200, json={"stake_transfers": [], "transfers": list(range(offset, min(offset + served, total)))})

        return serve

    for total in (8, 6):
        client, seen = make(capped(total))
        assert list(client.paginate("/account-transactions/", list_key="transfers", account="5Abc", limit=1000)) == list(range(total))
        assert [request.url.params.get("offset") for request in seen] == [None, "3", "6"], "a short page or an empty one ends the walk"

    full = {"stake_transfers": [], "transfers": [0] * 500}
    client, _ = make(lambda _: httpx.Response(200, json=full))
    with pytest.raises(taoswap.TaoswapError, match="LIST_TRUNCATED"):
        list(client.paginate("/account-transactions/", list_key="transfers", account="5Abc", limit=500, offset=9500))


def test_deprecation_is_reported_once_per_path() -> None:
    notices: list[dict[str, str | None]] = []
    headers = {"Deprecation": "@1787961600", "Sunset": "Thu, 25 Feb 2027 00:00:00 GMT"}
    client, _ = make(lambda _: httpx.Response(200, headers=headers, json={}), on_deprecation=notices.append)
    client.get("/portfolio-income/", account="a")
    client.get("/portfolio-income/", account="b")
    assert len(notices) == 1
    assert notices[0]["sunset"] == "Thu, 25 Feb 2027 00:00:00 GMT"


def test_a_retry_after_that_is_no_finite_number_counts_as_none() -> None:
    for header in ("inf", "1e999", "nan", "-inf", "soon"):
        limited = httpx.Response(429, headers={"Retry-After": header}, json={"detail": {"retry_after": 7}})
        assert _client._retry_after(limited, {"retry_after": 7}) == 7, header
        for endless in (float("inf"), 10**400):
            assert _client._retry_after(limited, {"retry_after": endless}) is None, header


def test_the_deprecation_warning_names_the_callers_line_whatever_method_it_calls() -> None:
    headers = {"Deprecation": "@1787961600"}
    calls: list[Callable[[taoswap.Taoswap], object]] = [
        lambda api: api.get("/subnets/"),
        lambda api: api.subnets(),
        lambda api: next(api.paginate("/subnets/", list_key="rows"), None),
    ]
    for call in calls:
        client, _ = make(lambda _: httpx.Response(200, headers=headers, json={"rows": []}))
        with pytest.warns(FutureWarning, match="is deprecated") as warned:
            call(client)
        assert [warning.filename for warning in warned] == [__file__]


def test_the_deprecation_warning_leaves_out_the_account_asked_for() -> None:
    client, _ = make(lambda _: httpx.Response(200, headers={"Deprecation": "@1787961600"}, json={}))
    with pytest.warns(FutureWarning) as warned:
        client.get("/portfolio-income/", account="5Abc")
    changelog = "https://api.taoswap.org/changelog/"
    assert str(warned[0].message) == f"https://api.taoswap.org/portfolio-income/ is deprecated. See {changelog}"


def test_named_methods_call_their_manifest_operations() -> None:
    manifest = json.loads((ROOT / "openapi" / "manifest.json").read_text())["operations"]
    expected = {name: path for path, users in manifest.items() for name in users["python"]}
    generic = {"get", "url", "paginate", "close"}
    defined = {name for name in vars(taoswap.Taoswap) if not name.startswith("_") and callable(getattr(taoswap.Taoswap, name))} - generic
    assert defined == set(expected)

    client, seen = make(lambda _: httpx.Response(200, json={}))
    arguments = {"netuid": 64, "hotkey": "5Hot", "coldkey": "5Cold", "q": "64"}
    for name, template in expected.items():
        method = getattr(client, name)
        names = method.__code__.co_varnames[1 : method.__code__.co_argcount]
        method(*(arguments[arg] for arg in names))
        pattern = "^" + re.sub(r"\\\{\w+\\\}", "[^/]+", re.escape(template)) + "$"
        assert re.match(pattern, seen[-1].url.path), (name, seen[-1].url.path, template)


def test_version_matches_pyproject() -> None:
    pyproject = (ROOT / "python" / "pyproject.toml").read_text()
    match = re.search(r'^version = "([^"]+)"', pyproject, re.MULTILINE)
    assert match is not None
    assert match.group(1) == taoswap.__version__
