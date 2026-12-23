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


def movement(block: int, timestamp: str | None, tao_rao: int = 1_000_000_000) -> dict[str, Any]:
    return {
        "block": block,
        "event_idx": 3,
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
    handler = ledger(rows, arrives=movement(102, "2026-01-02T09:00:00+00:00"))
    assert run(monkeypatch, "coldkey-tax-export/export.py", handler, "5F", "--year", "2025", "--out", str(out)) == 0
    assert blocks(out) == list(range(101, 0, -1))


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
