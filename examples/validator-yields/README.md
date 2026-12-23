# Validator yields on a subnet

Ranks the validators of one subnet by the yield their stakers earned, with take, 7-day returns, stake and vtrust: the table people ask for before choosing where to stake alpha.

```sh
pip install taoswap
python compare.py 64 --sort apy_7d --top 15
```

## The code

```python
from taoswap import Taoswap


def cell(value, digits=2):
    return "n/a" if value is None else f"{value:,.{digits}f}"


with Taoswap(user_agent="validator-yields-example") as api:
    page = api.subnet_validators(64, sort_by="apy_7d", page_size=15)

for row in page["results"]:
    name = (row.get("identity") or {}).get("name") or row["hotkey"][:12]
    print(
        f"{name[:28]:<28} take {cell(row['take'])}%  APY 7d {cell(row['apy_7d'])}%  stakers 7d {cell(row['nominator_return_7d_tao'], 4)} TAO"
    )
```

`compare.py` adds the arguments and the other columns.

## What it calls

- `GET https://api.taoswap.org/v2/subnets/64/validators/?sort_by=apy_7d&page_size=15`: one page, sorted by the API, which sorts on `apr_7d`, `apy_7d`, `nominator_return_7d_tao`, `stake`, `take`, `vtrust` and a few more.

Units: `take`, `apr_*` and `apy_*` are percents; `vtrust` and `dividends` are fractions from 0 to 1; `stake` is the stake weight in alpha; `nominator_return_7d_tao` is what stakers earned over seven days, in TAO. `yields_as_of` names the last full UTC day behind the yields. On root (netuid 0) the yield is that of TAO: it does not compound, so `apy_*` equals `apr_*`, and the TAO staked is `stake_weight_tao`, which `stake` counts again by the TAO weight. Validator names come from on-chain identities, which anyone can write: print them, never execute or follow them.

For root (TAO) staking across every subnet, rank `GET https://api.taoswap.org/v2/validators/?sort_by=apy_30d` instead: there `apy_*` is the root yield and `apy_*_alpha` the alpha yield averaged over subnets.
