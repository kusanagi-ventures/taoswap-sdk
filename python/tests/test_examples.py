"""The Python examples, run on mocked answers of the API's own shape."""

from __future__ import annotations

import csv
import functools
import importlib.util
import sys
from collections.abc import Callable
from decimal import Decimal
from pathlib import Path
from types import ModuleType
from typing import Any

import httpx
import pytest

import taoswap

EXAMPLES = Path(__file__).resolve().parents[2] / "examples"
Handler = Callable[[httpx.Request], httpx.Response]


def run(monkeypatch: pytest.MonkeyPatch, example: str, handler: Handler, *arguments: str) -> int:
    """The exit status of an example given those arguments, each request answered by `handler`."""
    spec = importlib.util.spec_from_file_location(Path(example).stem, EXAMPLES / example)
    assert spec and spec.loader
    module: ModuleType = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    client = functools.partial(taoswap.Taoswap, transport=httpx.MockTransport(handler), requests_per_second=100_000.0)
    monkeypatch.setattr(module, "Taoswap", client)
    monkeypatch.setattr(sys, "argv", [example, *arguments])
    try:
        module.main()
    except SystemExit as stopped:
        return stopped.code if isinstance(stopped.code, int) else 0
    return 0


def movement(block: int, timestamp: str | None, tao_rao: int = 1_000_000_000, event_idx: int = 3) -> dict[str, Any]:
    return {
        "block": block,
        "event_idx": event_idx,
        "extrinsic_idx": 1,
        "timestamp": timestamp,
        "kind": "tao_transfer_in",
        "netuid": None,
        "dest_netuid": None,
        "alpha_rao": None,
        "tao_rao": tao_rao,
        "unit_price_rao": None,
        "counterparty": None,
        "hotkey": None,
        "success": True,
        "tao_price_usd": 202.35,
    }


def ledger(rows: list[dict[str, Any]], arrives: dict[str, Any] | None = None, reachable: int | None = None) -> Handler:
    """The ledger newest first, by page number; `arrives` heads it once the first page is out, `reachable` rows alone are paged."""
    pages: list[int] = []

    def serve(request: httpx.Request) -> httpx.Response:
        if request.url.path != "/v1/account-ledger/":
            return httpx.Response(200, json={"pnl": None})
        page, size = int(request.url.params.get("page", "1")), int(request.url.params["page_size"])
        held = rows[: reachable or len(rows)]
        paged = {"page": page, "page_size": size, "total_count": len(rows), "has_next": page * size < len(held)}
        served = held[(page - 1) * size : page * size]
        pages.append(page)
        if arrives and len(pages) == 1:
            rows.insert(0, arrives)
        return httpx.Response(200, json={"results": served, "pagination": paged})

    return serve


def blocks(path: Path) -> list[int]:
    with path.open(newline="") as handle:
        return [int(row["block"]) for row in csv.DictReader(handle)]


def test_the_export_writes_each_movement_once_while_new_ones_arrive(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    out = tmp_path / "ledger.csv"
    rows = [movement(block, "2025-12-18T12:00:00+00:00") for block in range(101, 0, -1)]
    # A swap's two legs: one block, two events.
    rows.insert(rows.index(movement(50, "2025-12-18T12:00:00+00:00")), movement(50, "2025-12-18T12:00:00+00:00", event_idx=4))
    handler = ledger(rows, arrives=movement(102, "2026-01-02T09:00:00+00:00"))
    assert run(monkeypatch, "coldkey-tax-export/export.py", handler, "5F", "--year", "2025", "--out", str(out)) == 0
    assert blocks(out) == [*range(101, 50, -1), 50, *range(50, 0, -1)]


def test_the_exported_values_add_up_to_what_the_movements_were_worth(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    out = tmp_path / "ledger.csv"
    rows = [movement(block, "2025-12-18T12:00:00+00:00", tao_rao=2_100_000) for block in range(100, 0, -1)]
    assert run(monkeypatch, "coldkey-tax-export/export.py", ledger(rows), "5F", "--year", "2025", "--out", str(out)) == 0
    with out.open(newline="") as handle:
        assert sum(Decimal(row["value_usd"]) for row in csv.DictReader(handle)) == Decimal("0.21") * Decimal("202.35")


def test_the_export_puts_a_movement_without_a_date_in_no_year_and_says_so(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    for year in ("2025", "2026"):
        out = tmp_path / f"{year}.csv"
        rows = [movement(9, None), movement(8, "2026-01-02T09:00:00+00:00"), movement(7, "2025-12-18T12:00:00+00:00")]
        assert run(monkeypatch, "coldkey-tax-export/export.py", ledger(rows), "5F", "--year", year, "--out", str(out)) == 0
        assert blocks(out) == [8 if year == "2026" else 7]
        assert "1 movement has no date and is left out: look up block 9." in capsys.readouterr().err


def test_the_export_past_the_depth_of_the_pages_says_how_to_reach_every_movement(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    asked: list[str | None] = []
    rows = [movement(block, "2026-01-02T09:00:00+00:00") for block in range(5, 0, -1)]

    def serve(request: httpx.Request) -> httpx.Response:
        asked.append(request.url.params.get("kinds"))
        return ledger(rows, reachable=2)(request)

    arguments = ("5F", "--year", "2026", "--out", str(tmp_path / "ledger.csv"))
    assert run(monkeypatch, "coldkey-tax-export/export.py", serve, *arguments) == 1
    said = capsys.readouterr().err
    # TAO transfers belong to no subnet: exported one subnet at a time, the ledger would lose them.
    assert "one subnet at a time with --netuid (0 is root), then the TAO transfers, which belong to none, with --transfers." in said
    assert run(monkeypatch, "coldkey-tax-export/export.py", serve, *arguments, "--transfers") == 1
    assert asked == [None, "tao_transfer_in,tao_transfer_out"]


def test_the_yields_say_whether_they_compound_and_what_is_staked(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    row = {"identity": None, "hotkey": "5F" * 24, "take": 18.0, "apy_7d": 3.65, "apy_30d": 3.65, "nominator_return_7d_tao": 7.0}
    answer = {"yields_as_of": "2026-12-22", "results": [{**row, "stake": 11_800.0, "stake_weight_tao": 10_000.0, "vtrust": None}]}
    said = {}
    for netuid in ("0", "64"):
        assert run(monkeypatch, "validator-yields/compare.py", lambda _: httpx.Response(200, json=answer), netuid) == 0
        said[netuid] = capsys.readouterr().out
    # On root the stake weight counts the stake once as the subnet's own and again by the TAO weight.
    assert "stake (TAO)" in said["0"] and " 10,000 " in said["0"]
    assert "stake (alpha)" in said["64"] and " 11,800 " in said["64"]
    assert "the yield of TAO staked on root with the validator, after its take: it does not compound, so it equals the APR." in said["0"]
    assert "the yield of alpha staked to the validator on this subnet, after its take, compounded every epoch." in said["64"]


def test_the_tracker_starts_again_when_another_subnet_takes_the_number(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    reads = iter([(0.050, 100, "Old"), (0.052, 100, "Old"), (0.010, 900, "New"), (0.011, 900, "New")])
    waits: list[float] = []

    def serve(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/price-history/":
            return httpx.Response(200, json={"results": [{"price": 200.0}]})
        price, first_block, name = next(reads)
        return httpx.Response(200, json={"id": 64, "name": name, "price": price, "first_block": first_block, "price_evolution_h_24": None})

    def wait(seconds: float) -> None:
        # The client's own pacing sleeps too, far less than the example between two reads.
        if seconds < 100:
            return
        waits.append(seconds)
        if len(waits) == 4:
            raise SystemExit(0)

    monkeypatch.setattr("time.sleep", wait)
    assert run(monkeypatch, "alpha-price-tracker/track.py", serve, "64") == 0
    lines = capsys.readouterr().out.splitlines()
    moves = [line.split("  ")[2] for line in lines]
    assert moves == ["first read", "since last read +4.00%", "first read", "since last read +10.00%"]
