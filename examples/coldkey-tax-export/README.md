# Coldkey ledger and PnL export for taxes

Writes every TAO and alpha movement of one coldkey during a year to a CSV (buys, sells, swaps, moves, transfers, burns), each with the TAO/USD price at its block and its value in USD, then prints the coldkey's realized and unrealized profit and loss under two cost-basis methods.

```sh
pip install taoswap
python export.py <coldkey> --year 2026 --out ledger-2026.csv
```

Not tax advice: what counts as a disposal or as income depends on where you file.

## The code

```python
import sys

from taoswap import Taoswap, TaoswapError

with Taoswap(user_agent="coldkey-tax-export-example") as api:
    rows = {}
    try:
        for row in api.paginate("/v1/account-ledger/", account=coldkey, page_size=100):
            if row["timestamp"] is None:
                continue  # no date, so no year: export.py names its block
            year = int(row["timestamp"][:4])
            if year < 2026:
                break  # newest first: the year is complete
            if year == 2026:
                # One entry per event: a movement that arrives meanwhile shifts the pages, and the next one repeats a row.
                rows[row["block"], row["event_idx"]] = row  # tao_rao, alpha_rao and unit_price_rao are in rao: divide by 10**9
    except TaoswapError as error:
        if error.code != "LIST_TRUNCATED":
            raise
        sys.exit(f"Incomplete: {error.message}. Export one subnet at a time with netuid=, then the TAO transfers with kinds=.")
    pnl = api.portfolio_pnl(coldkey)
```

`export.py` adds the arguments, the CSV columns below with exact `Decimal` conversions, the blocks of the movements without a date, which it leaves out, and the PnL printout.

## What it calls

- `GET https://api.taoswap.org/v1/account-ledger/?account=<coldkey>&page_size=100&page=N`, newest first, until the rows reach the year before.
- `GET https://api.taoswap.org/portfolio-pnl-apy/?account=<coldkey>`: `pnl.realized` and `pnl.unrealized`, in rao (`tao`) and in USD as decimal strings (`usd_throughout` books each leg at the TAO/USD of its hour).

## Columns

| Column          | Unit                                                           |
| --------------- | -------------------------------------------------------------- |
| `alpha`, `tao`  | whole alpha and TAO, converted from rao exactly                |
| `tao_per_alpha` | the leg's own price, TAO per alpha                             |
| `tao_usd`       | TAO in USD at the block's hour                                 |
| `value_usd`     | `tao` times `tao_usd`, unrounded: round a total, not its parts |
| `extrinsic`     | `{block}-{index}`, to look up on `/extrinsics/{extrinsic_id}/` |

Auto-staked miner incentive (`alpha_reward`) outnumbers every other kind, so it is left out unless you pass `--rewards`. The ledger serves pages that start at most 10,000 rows deep, 10,100 rows at 100 a page: when the year runs deeper, the export stops with exit status 1, says the file is incomplete, and asks to export it in parts, each to its own `--out`: one subnet at a time with `--netuid`, then the TAO transfers, which belong to no subnet, with `--transfers`. At 100 rows a request and 4 requests a second, a year of a busy account takes seconds; the client waits out any `429`.
