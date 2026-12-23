"""Print a subnet's alpha price at a steady pace, in TAO and in USD.

Usage: python track.py 64 [--every 120]
"""

from __future__ import annotations

import argparse
import contextlib
import math
import time
from datetime import datetime, timezone

from taoswap import Taoswap, TaoswapError

TAO_USD_REFRESH_SECONDS = 600
# The API caches the subnet route for 2 minutes: reading it faster returns the same answer.
MIN_EVERY_SECONDS = 120


def main() -> None:
    parser = argparse.ArgumentParser(description="Track a subnet's alpha price from https://api.taoswap.org.")
    parser.add_argument("netuid", type=int, help="subnet netuid, such as 64")
    parser.add_argument("--every", type=float, default=120.0, help=f"seconds between reads, {MIN_EVERY_SECONDS} at least")
    args = parser.parse_args()
    if not math.isfinite(args.every) or args.every < MIN_EVERY_SECONDS:
        parser.error(f"--every must be {MIN_EVERY_SECONDS} seconds or more: the API caches a subnet's answer that long")

    with Taoswap(user_agent="alpha-price-tracker-example") as api:
        tao_usd: float | None = None
        tao_usd_read_at = float("-inf")
        previous: float | None = None
        first_block: int | None = None
        while True:
            try:
                if time.monotonic() - tao_usd_read_at > TAO_USD_REFRESH_SECONDS:
                    tao_usd = api.tao_price(limit=1)["results"][-1]["price"]
                    tao_usd_read_at = time.monotonic()
                subnet = api.subnet(args.netuid, omit="neurons,conviction,hyperparameters")
            except TaoswapError as error:
                # Network failures and timeouts arrive as TaoswapError too, with the httpx error as __cause__.
                print(f"read skipped: {error}", flush=True)
            else:
                if subnet["first_block"] != first_block:
                    # Another subnet took the number: its price is another token's.
                    previous, first_block = None, subnet["first_block"]
                price = subnet["price"]
                usd = f"${price * tao_usd:,.4f}" if tao_usd else "USD unknown"
                since = f"since last read {(price / previous - 1) * 100:+.2f}%" if previous else "first read"
                day = subnet.get("price_evolution_h_24")
                day_text = f"{day:+.2f}%" if day is not None else "n/a"
                stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                print(f"{stamp}  SN{args.netuid} {subnet['name']}: {price:.6f} TAO ({usd})  {since}  24h {day_text}", flush=True)
                previous = price
            time.sleep(args.every)


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        main()
