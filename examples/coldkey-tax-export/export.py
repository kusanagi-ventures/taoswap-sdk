"""Export one coldkey's TAO and alpha movements for a year to CSV, then print its PnL.

Usage: python export.py <coldkey> [--year 2026] [--netuid 64 | --transfers] [--rewards] [--out ledger.csv]

Not tax advice: check what your jurisdiction counts as a disposal or as income.
"""

from __future__ import annotations

import argparse
import csv
import sys
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from taoswap import Taoswap, TaoswapError

RAO = Decimal(10**9)
COLUMNS = [
    "timestamp_utc",
    "block",
    "extrinsic",
    "kind",
    "netuid",
    "dest_netuid",
    "alpha",
    "tao",
    "tao_per_alpha",
    "tao_usd",
    "value_usd",
    "counterparty",
    "hotkey",
    "success",
]


def whole(rao: int | None) -> Decimal | None:
    return None if rao is None else Decimal(rao) / RAO


def csv_row(row: dict[str, Any]) -> list[Any]:
    tao = whole(row["tao_rao"])
    price = row["tao_price_usd"]
    value = tao * Decimal(str(price)) if tao is not None and price is not None else None
    extrinsic = f"{row['block']}-{row['extrinsic_idx']}" if row["extrinsic_idx"] is not None else ""
    return [
        row["timestamp"],
        row["block"],
        extrinsic,
        row["kind"],
        row["netuid"],
        row["dest_netuid"],
        whole(row["alpha_rao"]),
        tao,
        whole(row["unit_price_rao"]),
        price,
        value,
        row["counterparty"],
        row["hotkey"],
        row["success"],
    ]


def main() -> None:
    parser = argparse.ArgumentParser(description="Export a coldkey's ledger from https://api.taoswap.org to CSV.")
    parser.add_argument("coldkey")
    parser.add_argument("--year", type=int, default=datetime.now(timezone.utc).year)
    part = parser.add_mutually_exclusive_group()
    part.add_argument("--netuid", type=int, help="one subnet only, 0 being root, without the TAO transfers, which belong to none")
    part.add_argument("--transfers", action="store_true", help="the TAO transfers only")
    parser.add_argument("--rewards", action="store_true", help="add alpha_reward rows, the auto-staked incentive")
    parser.add_argument("--out", default="ledger.csv")
    args = parser.parse_args()

    written = 0
    seen: set[tuple[int, int]] = set()
    undated: list[str] = []
    with Taoswap(user_agent="coldkey-tax-export-example") as api, open(args.out, "w", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(COLUMNS)
        rows = api.paginate(
            "/v1/account-ledger/",
            account=args.coldkey,
            page_size=100,
            netuid=args.netuid,
            kinds="tao_transfer_in,tao_transfer_out" if args.transfers else None,
            include_rewards=args.rewards or None,
        )
        try:
            for row in rows:
                # A movement that arrives meanwhile shifts the pages: the next one repeats the last row of this one.
                movement = (row["block"], row["event_idx"])
                if movement in seen:
                    continue
                seen.add(movement)
                if row["timestamp"] is None:
                    undated.append(str(row["block"]))
                    continue
                year = int(row["timestamp"][:4])
                if year > args.year:
                    continue
                if year < args.year:
                    break  # newest first: the year is complete
                writer.writerow(csv_row(row))
                written += 1
        except TaoswapError as error:
            if error.code not in ("LIST_TRUNCATED", "VALIDATION_ERROR"):
                raise
            print(
                f"{args.out} is incomplete: {written} movements written, then the ledger ran past the depth its pages reach.\n"
                f"{error.message}\n"
                "Narrow the export, without --rewards and each part to its own --out: one subnet at a time with --netuid (0 is root), "
                "then the TAO transfers, which belong to none, with --transfers.",
                file=sys.stderr,
            )
            sys.exit(1)

        pnl = api.portfolio_pnl(args.coldkey)

    print(f"{written} movements of {args.year} written to {args.out}")
    if undated:
        what = "1 movement has no date and is" if len(undated) == 1 else f"{len(undated)} movements have no date and are"
        print(f"{what} left out: look up block {', '.join(undated)}.", file=sys.stderr)
    figures = pnl.get("pnl")
    if not figures:
        print("No PnL yet for this coldkey.")
        sys.exit(0)
    print(f"PnL over all time ({pnl['pnl_source']}, as of {pnl['as_of']}), TAO by average cost (wac) and first in first out (fifo):")
    for name in ("realized", "unrealized"):
        tao, usd = figures[name]["tao"], figures[name]["usd_throughout"]
        print(
            f"  {name:<10} {whole(tao['wac']):>14,.4f} TAO wac  {whole(tao['fifo']):>14,.4f} TAO fifo",
            end="",
        )
        print(f"  {Decimal(usd['wac']):>12,.2f} USD wac  {Decimal(usd['fifo']):>12,.2f} USD fifo")


if __name__ == "__main__":
    main()
