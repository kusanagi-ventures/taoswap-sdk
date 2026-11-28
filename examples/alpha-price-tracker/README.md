# Alpha price tracker

Prints one subnet's alpha price at a steady pace, in TAO per alpha and in US dollars, with the move since the last read (from the second line on) and over 24 hours.

```sh
pip install taoswap
python track.py 64 --every 120
```

```
2026-11-28 14:35:05 UTC  SN64 Chutes: 0.059774 TAO ($10.9464)  first read  24h -0.27%
```

## The code

```python
import time

from taoswap import Taoswap, TaoswapError

with Taoswap(user_agent="alpha-price-tracker-example") as api:
    while True:
        try:
            tao_usd = api.tao_price(limit=1)["results"][-1]["price"]
            subnet = api.subnet(64, omit="neurons,conviction,hyperparameters")
        except TaoswapError as error:  # API errors, network failures and timeouts alike
            print(f"read skipped: {error}")
        else:
            print(f"SN64 {subnet['name']}: {subnet['price']:.6f} TAO (${subnet['price'] * tao_usd:,.4f})")
        time.sleep(120)
```

`track.py` adds the arguments, reads the TAO/USD price every ten minutes instead of on every read, and prints the moves.

## What it calls

- `GET https://api.taoswap.org/v2/subnets/64/?omit=neurons,conviction,hyperparameters` on every read: the subnet's `price` (TAO per alpha) and `price_evolution_h_24` (percent).
- `GET https://api.taoswap.org/price-history/?limit=1` every ten minutes: the day's TAO price in USD.

No API key. The API caches the subnet route for 2 minutes, so `--every` is 120 seconds by default and at least: reading faster returns the same answer and spends your per-IP limit (300 requests a minute on this route). The client paces itself (4 requests a second at most) and waits out a `429`.
