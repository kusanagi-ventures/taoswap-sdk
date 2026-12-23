"""Compare the validators of one subnet by what their stakers earned.

Usage: python compare.py 64 [--sort apy_7d] [--top 15]
"""

from __future__ import annotations

import argparse
from typing import Any

from taoswap import Taoswap

SORTS = ["apy_7d", "apr_7d", "nominator_return_7d_tao", "stake", "take", "vtrust", "dividends"]


def cell(value: Any, digits: int = 2) -> str:
    return "n/a" if value is None else f"{value:,.{digits}f}"


def main() -> None:
    parser = argparse.ArgumentParser(description="Rank a subnet's validators by yield, from https://api.taoswap.org.")
    parser.add_argument("netuid", type=int)
    parser.add_argument("--sort", default="apy_7d", choices=SORTS, help="column the API sorts on, descending")
    parser.add_argument("--top", type=int, default=15, help="validators to show, 500 at most")
    args = parser.parse_args()

    with Taoswap(user_agent="validator-yields-example") as api:
        page = api.subnet_validators(args.netuid, sort_by=args.sort, page_size=min(args.top, 500))

    print(f"SN{args.netuid} validators by {args.sort}; yields close on {page.get('yields_as_of') or 'n/a'}")
    # On root, `stake` counts the TAO staked and adds it again by the TAO weight.
    stake, header = ("stake_weight_tao", "stake (TAO)") if args.netuid == 0 else ("stake", "stake (alpha)")
    print(f"{'validator':<28} {'take %':>7} {'APY 7d %':>9} {'APY 30d %':>10} {'stakers 7d TAO':>15} {header:>15} {'vtrust':>7}")
    for row in page["results"]:
        name = (row.get("identity") or {}).get("name") or f"{row['hotkey'][:12]}..."
        print(
            f"{name[:28]:<28} {cell(row['take']):>7} {cell(row['apy_7d']):>9} {cell(row['apy_30d']):>10} "
            f"{cell(row['nominator_return_7d_tao'], 4):>15} {cell(row[stake], 0):>15} {cell(row['vtrust'], 3):>7}"
        )
    if args.netuid == 0:
        print("APY is the yield of TAO staked on root with the validator, after its take: it does not compound, so it equals the APR.")
    else:
        print("APY is the yield of alpha staked to the validator on this subnet, after its take, compounded every epoch.")


if __name__ == "__main__":
    main()
