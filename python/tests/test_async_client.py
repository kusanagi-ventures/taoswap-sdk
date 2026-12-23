from __future__ import annotations

import asyncio
import inspect
import itertools
import json
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

import taoswap
from taoswap import _async_client, _client

Handler = Callable[[httpx.Request], httpx.Response | Awaitable[httpx.Response]]
ROOT = Path(__file__).resolve().parents[2]


class FakeClock:
    """A clock that a sleep moves forward at once, after which the sleeping task lets the others run."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.slept = 0.0

    def monotonic(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.slept += seconds
        self.now += seconds
        await asyncio.sleep(0)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeClock]:
    fake = FakeClock()
    monkeypatch.setattr(_async_client, "_now", fake.monotonic)
    monkeypatch.setattr(_async_client, "_sleep", fake.sleep)
    yield fake


def make(handler: Handler, **options: Any) -> tuple[taoswap.AsyncTaoswap, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    async def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        answer = handler(request)
        return answer if isinstance(answer, httpx.Response) else await answer

    options.setdefault("requests_per_second", 1000.0)
    return taoswap.AsyncTaoswap(transport=httpx.MockTransport(record), **options), seen


def envelope(code: str, message: str, detail: Any = None) -> dict[str, Any]:
    return {"error": True, "code": code, "message": message, "detail": detail}


def gaps(times: list[float]) -> list[float]:
    return [round(later - earlier, 3) for earlier, later in itertools.pairwise(times)]


def drain(rows: AsyncIterator[Any], into: list[Any] | None = None) -> list[Any]:
    """Every row of an async walk, collected into `into` so that the rows read before an error remain."""
    collected = [] if into is None else into

    async def read() -> None:
        async for row in rows:
            collected.append(row)

    asyncio.run(read())
    return collected


def test_get_fills_the_path_and_query_names_itself_and_closes() -> None:
    client, seen = make(lambda _: httpx.Response(200, json={"id": 64}), user_agent="my-bot/1.0")

    async def scenario() -> None:
        async with client:
            assert await client.get("/v2/subnets/{netuid}/", netuid=64, omit="neurons", delegators=True, mechid=None) == {"id": 64}
            await client.subnet_candles(64, from_="2026-01-01")
            await client.ledger("5Abc", kinds=["alpha_buy", "alpha_sell"])
            with pytest.raises(ValueError, match="takes no"):
                await client.validator("..")
            assert client.url("/search/", q="a b") == "https://api.taoswap.org/search/?q=a+b"
        assert client._http.is_closed

    asyncio.run(scenario())
    assert str(seen[0].url) == "https://api.taoswap.org/v2/subnets/64/?omit=neurons&delegators=true"
    assert (
        seen[0].headers["user-agent"]
        == f"my-bot/1.0 taoswap/{taoswap.__version__} (pypi; +https://github.com/kusanagi-ventures/taoswap-sdk)"
    )
    assert seen[0].headers["accept"] == "application/json"
    assert (seen[1].url.params["from"], seen[2].url.params["kinds"]) == ("2026-01-01", "alpha_buy,alpha_sell")
    assert len(seen) == 3, "no dot segment was sent"


def test_errors_a_redirect_and_a_body_that_is_not_json_raise_taoswap_errors() -> None:
    elsewhere = "https://elsewhere.example/v2/subnets/"
    answers = {
        "/subnet-price-history/": httpx.Response(400, json=envelope("VALIDATION_ERROR", "netuid is required", {"netuid": ["required"]})),
        "/network-stats/": httpx.Response(502, text="<html>Bad Gateway</html>"),
        "/old/": httpx.Response(410, json=envelope("ENDPOINT_REMOVED", "/old/ was removed.", {"replacement": "/v2/new/"})),
        "/v2/subnets/": httpx.Response(301, headers={"location": elsewhere}),
        "/search/": httpx.Response(200, text="<html>maintenance</html>"),
    }
    client, seen = make(lambda request: answers[request.url.path], max_retries=0)

    async def caught(call: Awaitable[Any]) -> taoswap.TaoswapError:
        with pytest.raises(taoswap.TaoswapError) as error:
            await call
        return error.value

    async def scenario() -> list[taoswap.TaoswapError]:
        calls = [client.get("/subnet-price-history/"), client.network_stats(), client.get("/old/"), client.subnets(), client.search("64")]
        return [await caught(call) for call in calls]

    invalid, gateway, removed, redirected, not_json = asyncio.run(scenario())
    assert (invalid.status, invalid.code, invalid.detail) == (400, "VALIDATION_ERROR", {"netuid": ["required"]})
    assert str(invalid) == "VALIDATION_ERROR (400) on GET https://api.taoswap.org/subnet-price-history/: netuid is required"
    assert (gateway.code, gateway.message) == ("HTTP_502", "Bad Gateway")
    assert removed.replacement == "/v2/new/"
    assert (redirected.code, redirected.status, redirected.detail) == ("REDIRECTED", 301, {"location": elsewhere})
    assert (not_json.status, not_json.code) == (200, "INVALID_JSON")
    assert len(seen) == 5, "nothing was retried or followed"


def test_429_waits_retry_after_then_succeeds(clock: FakeClock) -> None:
    answers = iter(
        [httpx.Response(429, headers={"Retry-After": "2"}, json=envelope("RATE_LIMITED", "slow down")), httpx.Response(200, json={"ok": 1})]
    )
    client, seen = make(lambda _: next(answers))
    assert asyncio.run(client.get("/network-stats/")) == {"ok": 1}
    assert len(seen) == 2
    assert clock.slept >= 2.0


def test_429_asking_too_long_fails_at_once_and_retries_stop(clock: FakeClock) -> None:
    client, seen = make(lambda _: httpx.Response(429, json=envelope("RATE_LIMITED", "banned", {"retry_after": 3600})))
    with pytest.raises(taoswap.TaoswapError) as caught:
        asyncio.run(client.trades())
    assert (caught.value.retry_after, len(seen)) == (3600.0, 1)

    client, seen = make(lambda _: httpx.Response(429, headers={"Retry-After": "0"}, json={}), max_retries=2)
    with pytest.raises(taoswap.TaoswapError):
        asyncio.run(client.trades())
    assert len(seen) == 3
    assert clock.slept == pytest.approx(3.0, abs=0.01), "a second at least, doubled"


def test_consecutive_429s_double_the_pause_until_a_success(clock: FakeClock) -> None:
    limited = httpx.Response(429, headers={"Retry-After": "1"}, json=envelope("RATE_LIMITED", "slow down"))
    answers = iter([limited, limited, httpx.Response(200, json={}), limited, httpx.Response(200, json={})])
    client, _ = make(lambda _: next(answers), max_retries=3)

    async def scenario() -> tuple[float, float]:
        await client.network_stats()
        first = clock.slept
        await client.network_stats()
        return first, clock.slept

    first, second = asyncio.run(scenario())
    assert first == pytest.approx(3.0, abs=0.01)
    assert second == pytest.approx(4.0, abs=0.01)


def test_the_last_allowed_429_still_pauses_the_client(clock: FakeClock) -> None:
    answers = iter([httpx.Response(429, json={}), httpx.Response(429, json={}), httpx.Response(200, json={})])
    times: list[float] = []

    def handler(_: httpx.Request) -> httpx.Response:
        times.append(_async_client._now())
        return next(answers)

    client, _ = make(handler, max_retries=1)

    async def scenario() -> None:
        with pytest.raises(taoswap.TaoswapError):
            await client.trades()
        await client.trades()

    asyncio.run(scenario())
    assert gaps(times) == [1.0, 2.0]


def test_a_retry_after_above_the_maximum_fails_at_once_and_holds_the_client(clock: FakeClock) -> None:
    answers = iter(
        [httpx.Response(429, headers={"Retry-After": "3600"}, json=envelope("RATE_LIMITED", "banned")), httpx.Response(200, json={})]
    )
    times: list[float] = []

    def handler(_: httpx.Request) -> httpx.Response:
        times.append(_async_client._now())
        return next(answers)

    client, _ = make(handler)

    async def scenario() -> None:
        with pytest.raises(taoswap.TaoswapError) as caught:
            await client.trades()
        assert (caught.value.status, caught.value.retry_after) == (429, 3600.0)
        with pytest.raises(taoswap.TaoswapError) as held:
            await client.trades()
        assert (held.value.status, held.value.code, held.value.retry_after) == (0, "RATE_LIMITED", 3600.0)
        assert len(times) == 1, "the held request was not sent"
        clock.now += 3540.0
        await client.trades()

    asyncio.run(scenario())
    assert gaps(times) == [3600.0]


def test_429s_of_requests_in_flight_together_count_once() -> None:
    arrived: list[httpx.Request] = []
    together = asyncio.Event()

    async def refuse(request: httpx.Request) -> httpx.Response:
        arrived.append(request)
        if len(arrived) == 4:
            together.set()
        await asyncio.wait_for(together.wait(), 5)
        return httpx.Response(429, headers={"Retry-After": "1"}, json={})

    client, _ = make(refuse, max_retries=0)

    async def call() -> int:
        with pytest.raises(taoswap.TaoswapError) as caught:
            await client.trades()
        return caught.value.status

    async def scenario() -> list[int]:
        return list(await asyncio.gather(*(call() for _ in range(4))))

    assert asyncio.run(scenario()) == [429] * 4
    assert client._pacer._streak == 1
    assert client._pacer.paused_for() <= 1.0


def test_a_long_retry_after_fails_the_request_already_waiting_for_its_turn() -> None:
    answers = iter(
        [httpx.Response(429, headers={"Retry-After": "2"}, json=envelope("RATE_LIMITED", "banned")), httpx.Response(200, json={})]
    )

    async def handler(_: httpx.Request) -> httpx.Response:
        answer = next(answers)
        if answer.status_code == 429:
            await asyncio.sleep(0.1)  # long enough for the other request to wait for its turn, 0.25 s after this one
        return answer

    client, seen = make(handler, requests_per_second=4.0, max_retry_wait=0.1)

    async def call() -> str:
        try:
            await client.trades()
        except taoswap.TaoswapError as error:
            return f"{error.status} {error.code}"
        return "sent"

    async def scenario() -> list[str]:
        return sorted(await asyncio.gather(call(), call()))

    started = time.monotonic()
    assert asyncio.run(scenario()) == ["0 RATE_LIMITED", "429 RATE_LIMITED"]
    assert len(seen) == 1, "the waiting request was not sent"
    assert time.monotonic() - started < 1.0, "it did not sleep through the API's 2 seconds"


def test_timeout_and_network_failures_raise_taoswap_errors_with_their_cause(clock: FakeClock) -> None:
    def timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=request)

    client, seen = make(timeout)
    with pytest.raises(taoswap.TaoswapError) as caught:
        asyncio.run(client.network_stats())
    assert (caught.value.status, caught.value.code, len(seen)) == (0, "TIMEOUT", 1)
    assert isinstance(caught.value.__cause__, httpx.ReadTimeout)

    def refused(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    client, seen = make(refused, max_retries=2)
    with pytest.raises(taoswap.TaoswapError) as caught:
        asyncio.run(client.network_stats())
    assert (caught.value.code, caught.value.message, len(seen)) == ("NETWORK_ERROR", "connection refused", 3)
    assert isinstance(caught.value.__cause__, httpx.ConnectError)
    assert str(caught.value) == "NETWORK_ERROR on GET https://api.taoswap.org/network-stats/: connection refused"
    assert clock.slept == pytest.approx(3.0, abs=0.01), "retried after 1 then 2 seconds"


def test_gateway_errors_are_retried_but_not_a_query_timeout(clock: FakeClock) -> None:
    answers = iter([httpx.Response(503, text="busy"), httpx.Response(504, text="slow"), httpx.Response(200, json={"ok": 1})])
    client, seen = make(lambda _: next(answers))
    assert asyncio.run(client.get("/trades/")) == {"ok": 1}
    assert len(seen) == 3
    assert clock.slept == pytest.approx(3.0, abs=0.01)

    client, seen = make(lambda _: httpx.Response(503, json=envelope("QUERY_TIMEOUT", "Narrow the filters")))
    with pytest.raises(taoswap.TaoswapError, match="QUERY_TIMEOUT"):
        asyncio.run(client.trades())
    assert len(seen) == 1


def test_pacing_spaces_request_starts_four_a_second_by_default(clock: FakeClock) -> None:
    client = taoswap.AsyncTaoswap(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={})))

    async def scenario() -> None:
        for _ in range(5):
            await client.network_stats()

    asyncio.run(scenario())
    assert clock.slept == pytest.approx(1.0)


def test_tasks_share_the_pacing_of_their_client(clock: FakeClock) -> None:
    client = taoswap.AsyncTaoswap(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={})))

    async def scenario() -> None:
        await asyncio.gather(*(client.network_stats() for _ in range(5)))

    asyncio.run(scenario())
    assert clock.slept == pytest.approx(1.0), "five tasks start a quarter of a second apart"


def test_a_task_cancelled_before_its_start_takes_nothing_from_the_next_ones() -> None:
    starts: list[float] = []

    def answer(_: httpx.Request) -> httpx.Response:
        starts.append(time.monotonic())
        return httpx.Response(200, json={})

    client, _ = make(answer, requests_per_second=20.0)

    async def scenario() -> float:
        await client.network_stats()
        for _ in range(10):
            typed = [asyncio.create_task(client.network_stats()) for _ in range(3)]
            await asyncio.sleep(0.002)
            for task in typed:
                task.cancel()
        sent = time.monotonic()
        await asyncio.gather(*(client.network_stats() for _ in range(3)))
        return sent

    sent = asyncio.run(scenario())
    assert starts[-1] - sent < 0.4, "thirty cancelled requests would have held it for a second and a half"
    assert all(start - starts[0] > 0.05 * turn - 0.005 for turn, start in enumerate(starts))


def test_requests_in_flight_are_capped() -> None:
    state = {"now": 0, "peak": 0}

    async def slow(_: httpx.Request) -> httpx.Response:
        state["now"] += 1
        state["peak"] = max(state["peak"], state["now"])
        await asyncio.sleep(0.02)
        state["now"] -= 1
        return httpx.Response(200, json={})

    client, _ = make(slow, max_in_flight=2)

    async def scenario() -> None:
        await asyncio.gather(*(client.network_stats() for _ in range(8)))

    asyncio.run(scenario())
    assert state["peak"] == 2


def test_paginate_walks_pages() -> None:
    pages = {
        "1": {"results": [1, 2], "pagination": {"page": 1, "has_next": True}},
        "2": {"results": [3, 4], "pagination": {"page": 2, "has_next": True}},
        "3": {"results": [5], "pagination": {"page": 3, "has_next": False}},
    }
    client, seen = make(lambda request: httpx.Response(200, json=pages[request.url.params.get("page", "1")]))
    assert drain(client.paginate("/v1/account-ledger/", account="5Abc", page_size=2)) == [1, 2, 3, 4, 5]
    assert [request.url.params.get("page") for request in seen] == [None, "2", "3"]


def test_paginate_follows_the_trades_cursor_and_stops_at_max_items() -> None:
    def trades(request: httpx.Request) -> httpx.Response:
        before = request.url.params.get("before")
        block = int(before.split("-")[0]) if before else 100
        return httpx.Response(200, json={"results": [block, block - 1], "pagination": {"has_next": True, "next_before": f"{block - 1}-7"}})

    client, seen = make(trades)
    assert drain(client.paginate("/trades/", netuid=64, page=1, max_items=5)) == [100, 99, 99, 98, 98]
    assert len(seen) == 3
    assert seen[2].url.params["before"] == "98-7"
    assert "page" not in seen[2].url.params


def test_paginate_follows_the_cursor_of_a_list_that_has_one() -> None:
    def delegators(request: httpx.Request) -> httpx.Response:
        start = int(request.url.params.get("after", "0"))
        cursor = str(start + 2) if start + 2 < 5 else None
        paged = {"page": 1, "page_size": 2, "total_count": 10_677, "has_next": cursor is not None, "next_cursor": cursor}
        return httpx.Response(200, json={"delegators": list(range(start, min(start + 2, 5))), "delegators_pagination": paged})

    client, seen = make(delegators)
    assert drain(client.paginate("/v2/validators/{hotkey}/", list_key="delegators", hotkey="5F", page=1)) == [0, 1, 2, 3, 4]
    asked = [(request.url.params.get("after"), request.url.params.get("page")) for request in seen]
    assert asked == [(None, "1"), ("2", None), ("4", None)]


def test_paginate_raises_once_the_depth_cap_ends_the_walk() -> None:
    def ledger(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params.get("page", "1"))
        pagination = {"page": page, "page_size": 2, "total_count": 7, "reachable_count": 4, "has_next": page < 2}
        return httpx.Response(200, json={"results": [page * 10, page * 10 + 1], "pagination": pagination})

    client, _ = make(ledger)
    rows: list[int] = []
    with pytest.raises(taoswap.TaoswapError) as caught:
        drain(client.paginate("/v1/account-ledger/", account="5Abc", page_size=2), rows)
    assert rows == [10, 11, 20, 21]
    assert caught.value.code == "LIST_TRUNCATED"
    assert "after 4 of 7 rows" in caught.value.message
    assert drain(client.paginate("/v1/account-ledger/", account="5Abc", allow_truncated=True)) == [10, 11, 20, 21]


def test_paginate_caps_pages_and_stops_on_a_repeated_cursor(monkeypatch: pytest.MonkeyPatch) -> None:
    def endless(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params.get("page", "1"))
        return httpx.Response(200, json={"results": [page], "pagination": {"page": page, "has_next": True}})

    client, _ = make(endless)
    assert drain(client.paginate("/v2/subnets/{netuid}/validators/", netuid=64, max_pages=3)) == [1, 2, 3]
    monkeypatch.setattr(_client, "_DEFAULT_MAX_PAGES", 3)
    with pytest.raises(taoswap.TaoswapError, match="PAGE_LIMIT"):
        drain(client.paginate("/v2/subnets/{netuid}/validators/", netuid=64))

    stuck = {"results": [1], "pagination": {"has_next": True, "truncated": False, "next_before": "100-1"}}
    client, seen = make(lambda _: httpx.Response(200, json=stuck))
    with pytest.raises(taoswap.TaoswapError, match="PAGINATION_STALLED"):
        drain(client.paginate("/trades/"))
    assert len(seen) == 2


def test_paginate_walks_one_list_of_account_transactions() -> None:
    def capped(request: httpx.Request) -> httpx.Response:
        offset, served = int(request.url.params.get("offset", "0")), min(int(request.url.params["limit"]), 3)
        return httpx.Response(200, json={"stake_transfers": [], "transfers": list(range(offset, min(offset + served, 8)))})

    client, seen = make(capped)
    with pytest.raises(ValueError, match="list_key"):
        drain(client.paginate("/account-transactions/", account="5Abc"))
    assert drain(client.paginate("/account-transactions/", list_key="transfers", account="5Abc", limit=1000)) == list(range(8))
    assert [request.url.params.get("offset") for request in seen] == [None, "3", "6"], "a short page ends the walk"

    full = {"stake_transfers": [], "transfers": [0] * 500}
    client, _ = make(lambda _: httpx.Response(200, json=full))
    with pytest.raises(taoswap.TaoswapError, match="LIST_TRUNCATED"):
        drain(client.paginate("/account-transactions/", list_key="transfers", account="5Abc", limit=500, offset=9500))


def test_deprecation_is_reported_once_per_path_and_warns_at_the_caller_by_default() -> None:
    notices: list[dict[str, str | None]] = []
    headers = {"Deprecation": "@1787961600", "Sunset": "Thu, 25 Feb 2027 00:00:00 GMT"}

    async def twice(api: taoswap.AsyncTaoswap) -> None:
        await api.get("/portfolio-income/", account="a")
        await api.get("/portfolio-income/", account="b")

    async def named(api: taoswap.AsyncTaoswap) -> None:
        await api.subnets()

    client, _ = make(lambda _: httpx.Response(200, headers=headers, json={}), on_deprecation=notices.append)
    asyncio.run(twice(client))
    assert len(notices) == 1
    assert notices[0]["sunset"] == "Thu, 25 Feb 2027 00:00:00 GMT"

    client, _ = make(lambda _: httpx.Response(200, headers=headers, json={}))
    with pytest.warns(FutureWarning, match=r"/portfolio-income/\?account=a is deprecated, and answers 410 from") as warned:
        asyncio.run(twice(client))
    sync = taoswap.Taoswap(transport=httpx.MockTransport(lambda _: httpx.Response(200, headers=headers, json={})))
    with pytest.warns(FutureWarning) as warned_sync:
        sync.get("/portfolio-income/", account="a")
    with pytest.warns(FutureWarning, match="/v2/subnets/ is deprecated") as warned_named:
        asyncio.run(named(client))
    files = [warning.filename for warning in [*warned, *warned_sync, *warned_named] if issubclass(warning.category, FutureWarning)]
    assert files == [__file__] * 3, "both clients point the warning at the line that calls them"


def test_named_methods_call_their_manifest_operations_as_the_sync_ones_do() -> None:
    manifest = json.loads((ROOT / "openapi" / "manifest.json").read_text())["operations"]
    expected = {name: path for path, users in manifest.items() for name in users["python"]}
    generic = {"get", "url", "paginate", "aclose"}
    defined = {name for name in vars(taoswap.AsyncTaoswap) if not name.startswith("_") and callable(getattr(taoswap.AsyncTaoswap, name))}
    assert defined - generic == set(expected)

    client, seen = make(lambda _: httpx.Response(200, json={}))
    arguments = {"netuid": 64, "hotkey": "5Hot", "coldkey": "5Cold", "q": "64"}

    async def scenario() -> None:
        for name in expected:
            method = getattr(client, name)
            await method(*(arguments[arg] for arg in inspect.signature(method).parameters if arg != "params"))

    asyncio.run(scenario())
    for (name, template), request in zip(expected.items(), seen, strict=True):
        assert inspect.iscoroutinefunction(getattr(taoswap.AsyncTaoswap, name)), name
        assert inspect.signature(getattr(taoswap.AsyncTaoswap, name)) == inspect.signature(getattr(taoswap.Taoswap, name)), name
        pattern = "^" + re.sub(r"\\\{\w+\\\}", "[^/]+", re.escape(template)) + "$"
        assert re.match(pattern, request.url.path), (name, request.url.path, template)
