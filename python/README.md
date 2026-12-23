# taoswap

Python client for the [Taoswap API](https://api.taoswap.org/llms.txt): free Bittensor data as JSON, with no API key. Subnets and their alpha prices, candles, validators and their yields, metagraphs, coldkey portfolios, PnL, ledgers, transfers, trades, search and network stats.

```sh
pip install taoswap
```

```python
from taoswap import Taoswap

with Taoswap(user_agent="my-bot/1.0") as api:
    subnet = api.subnet(64, omit="neurons,conviction,hyperparameters")
    print(subnet["name"], subnet["price"], "TAO per alpha")

    candles = api.subnet_candles(64, resolution="D", limit=30)["results"]

    for trade in api.paginate("/trades/", netuid=64, page_size=200, max_items=1000):
        print(trade["block"], trade["side"], trade["tao_rao"] / 1e9, "TAO")

    history = api.get("/v2/subnets/{netuid}/history/", netuid=64, days=30)
```

Answers are plain dicts, exactly as the API serves them, typed from the API's schema (see [Types](#types)). `AsyncTaoswap` offers the same methods to asyncio code. Python 3.10 or later; one dependency, `httpx`.

## Methods

`get(path, **params)` calls any GET operation: `{name}` placeholders in the path take the parameter of that name, quoted, the rest become the query, `None` is dropped, lists are joined with commas and a trailing underscore spells a Python keyword (`from_=` sends `from=`). A missing trailing slash is added, as every route ends with one. `url(path, **params)` returns the URL without calling it.

`paginate(path, *, list_key=None, max_items=None, max_pages=None, allow_truncated=False, **params)` yields each row of the answer's list: it follows the list's cursor where the API serves one (`before` on `/trades/`; `after` on a validator's or a subnet's `delegators` and on a fund's deposits and swaps), which a row that arrives meanwhile does not shift, else walks `page`, and on `/account-transactions/` steps `offset` by the rows received until a short or empty page, whatever `limit` the server honours; `list_key` picks `transfers` or `stake_transfers` there, `delegators` on a validator, and on a subnet asked with `delegators=True`, beside `omit="neurons,conviction,hyperparameters"` so that no page repeats its metagraph. The API serves pages that start at most 10,000 rows deep (`pagination.reachable_count`); when that cap ends a walk before the list does, `paginate` first yields every reachable row, then raises `TaoswapError` with the code `LIST_TRUNCATED`. Narrow the query (a date range, one netuid, fewer kinds), or pass `allow_truncated=True` to accept the cut. Without `max_pages`, a walk raises `PAGE_LIMIT` after 1,000 pages; it raises `PAGINATION_STALLED` if the API ever points back to a page already read.

One method per stable operation except `/v1/miner-rewards/`, which `get()` calls. Each passes its keyword arguments as query parameters:

| Method                      | Operation                              | Returns               |
| --------------------------- | -------------------------------------- | --------------------- |
| `subnets()`                 | `GET /v2/subnets/`                     | `SubnetListV2`        |
| `subnet(netuid)`            | `GET /v2/subnets/{netuid}/`            | `SubnetDetailV2`      |
| `subnet_history(netuid)`    | `GET /v2/subnets/{netuid}/history/`    | `SubnetHistoryV2`     |
| `subnet_validators(netuid)` | `GET /v2/subnets/{netuid}/validators/` | `SubnetValidators`    |
| `subnet_candles(netuid)`    | `GET /subnet-price-history/`           | `SubnetPriceHistory`  |
| `tao_price()`               | `GET /price-history/`                  | `PriceHistory`        |
| `validators()`              | `GET /v2/validators/`                  | `ValidatorList`       |
| `validator(hotkey)`         | `GET /v2/validators/{hotkey}/`         | `ValidatorDetailV2`   |
| `validator_history(hotkey)` | `GET /v2/validators/{hotkey}/history/` | `ValidatorHistory`    |
| `metagraph(netuid)`         | `GET /metagraph/{netuid}/`             | `Metagraph`           |
| `trades()`                  | `GET /trades/`                         | `PaginatedTrade`      |
| `portfolio(coldkey)`        | `GET /portfolio-balance/`              | `PortfolioBalance`    |
| `portfolio_pnl(coldkey)`    | `GET /portfolio-pnl-apy/`              | `PortfolioPnlApy`     |
| `ledger(coldkey)`           | `GET /v1/account-ledger/`              | `AccountLedger`       |
| `transactions(coldkey)`     | `GET /account-transactions/`           | `AccountTransactions` |
| `search(q)`                 | `GET /search/`                         | `SearchResults`       |
| `network_stats()`           | `GET /network-stats/`                  | `NetworkStats`        |

These operations are stable: Taoswap gives at least 180 days of notice before removing one.

## Types

The named methods return TypedDicts generated from the API's OpenAPI schema, one for each answer and for each object within it, so an editor completes their keys and mypy or pyright checks them. `taoswap.types` exports them all; `get()` and `paginate()` return `Any`.

```python
from taoswap.types import SubnetDetailV2, TradeRow
```

A nullable field is typed `X | None`. A key the schema leaves optional, such as a block that `omit=` drops, may be missing: read it with `.get()`. The types declare exactly the keys the schema declares, so mypy reports any other key; to read one the API added after your release, view the answer as a plain mapping:

```python
from collections.abc import Mapping
from typing import Any

raw: Mapping[str, Any] = subnet
print(raw["a_new_field"])
```

At runtime the answers stay the dicts the API served, neither checked nor converted.

## Asyncio

`AsyncTaoswap` takes the same options, with an `httpx.AsyncBaseTransport` as `transport`, and offers the same methods with the same answer types, awaited. `paginate()` is an async iterator, and `aclose()` closes a client used outside `async with`.

```python
import asyncio

from taoswap import AsyncTaoswap


async def main() -> None:
    async with AsyncTaoswap(user_agent="my-bot/1.0") as api:
        subnet, candles = await asyncio.gather(api.subnet(64, omit="neurons"), api.subnet_candles(64, resolution="D", limit=30))
        print(subnet["name"], subnet["price"], "TAO per alpha;", len(candles["results"]), "daily candles")
        async for trade in api.paginate("/trades/", netuid=64, page_size=200, max_items=1000):
            print(trade["block"], trade["side"], trade["tao_rao"] / 1e9, "TAO")


asyncio.run(main())
```

The tasks that share a client share its pacing and the pause a `429` sets, and it raises the errors `Taoswap` raises. Keep each client to one event loop.

## Links to taoswap.org

A site or a bot can prepare an action as a taoswap.org link: the user opens it, reviews the prefilled form and signs in their own wallet. Nothing is signed or sent before they do, and no key or seed phrase leaves their wallet.

```python
from taoswap import limit_order_link, trade_link, transfer_link, wallet_creation_link

trade_link(sell="tao", buy=64, amount=10)  # https://taoswap.org/?sell=tao&buy=64&amount=10
trade_link(sell=64, buy="tao", amount="250.5", hotkey=hotkey, utm={"source": "my-bot"})
limit_order_link(side="buy", netuid=64, amount=10, price="0.05", expiry_days=7)
transfer_link(to=recipient, amount="1.5")
wallet_creation_link()
```

| Builder                | Link                                                                | Amount                                                                                   |
| ---------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `trade_link`           | `/?sell=<tao, root or netuid>&buy=<tao, root or netuid>&amount=<x>` | In the sold asset: TAO, or alpha of the sold subnet; 6 decimals at most                  |
| `limit_order_link`     | `/swap/limit?buy=<netuid>&amount=<x>&price=<p>&expiry=7`            | TAO for a buy, alpha for a sell, or `"all"` to sell a whole position; 6 decimals at most |
| `transfer_link`        | `/send?to=<address>&amount=<x>`                                     | TAO, 6 decimals at most                                                                  |
| `wallet_creation_link` | `/wallet/create`                                                    | none                                                                                     |

A trade sells `"tao"` (free TAO) or a subnet's alpha by netuid, 0 being root, which the link writes `root`: `sell="tao"` stakes, `buy="tao"` unstakes, two netuids swap. `hotkey` names the validator to stake to, or the one whose position is sold: on a swap between subnets, the position on `sell`, and the app picks the validator on `buy`. Without it, the app picks its preferred validator or the largest position. A limit order's price is in TAO per alpha, its expiry 1, 7 or 30 days (30 when left out), and `usd=` may replace its amount. Amounts take a `Decimal`, an `int`, a `float` or a string such as `"1.5"`. Every builder takes `app_url` (`https://taoswap.org` by default) and `utm`, a dict of `source`, `medium`, `campaign`, `term` and `content`.

The builders call nothing. They check a netuid (0 to 65535, 1 or more for a limit order), a positive amount within its decimals, and each address in full: SS58 prefix 42, a 32-byte account and its blake2b checksum, so a mistyped character is caught before the user opens the link. Six decimals is the app's input precision, and taoswap.org refuses a link with more. A value out of format raises `ValueError`. No builder knows which subnets exist: read the subnet from the API before you hand out its link, as the MCP server does.

## What the client does for you

- **Pacing**: at most 4 request starts a second and 4 requests in flight per client, across its threads or tasks, below the API's per-IP limits (most routes allow 300 requests a minute).
- **Retries**: a `429` holds every request of the client, across threads or tasks, for its `Retry-After` (a second at least), doubled for each `429` in a row up to `max_retry_wait` (60 seconds), until a request succeeds; the hold applies even when the request that drew it gives up, so a loop that logs errors and goes on stays paced. A `Retry-After` longer than `max_retry_wait` fails at once, and until it has passed the client sends nothing: it raises `RATE_LIMITED` with `status` 0 instead. A `502`, `503` or `504` from the proxy, or a network failure, retries after 1 then 2 seconds. Two retries at most; the API's own `QUERY_TIMEOUT` and a timeout of the client are not retried.
- **Errors**: `TaoswapError` carries `status`, `code`, `message`, `detail`, `url` and `retry_after`; on `410 ENDPOINT_REMOVED`, `error.replacement` names the successor. A network failure (`NETWORK_ERROR`) or a timeout (`TIMEOUT`) raises one too, `status` 0, with the httpx error as `__cause__`; an answer that is not JSON raises `INVALID_JSON`. A redirect is never followed: it raises `REDIRECTED` with its `location` in `detail`, so no answer comes from another host.
- **Deprecations**: a `Deprecation` header calls `on_deprecation` once per path, and emits a `FutureWarning` by default.
- **User-Agent**: `taoswap/<version>`, after your `user_agent`. Name your app there: it is how Taoswap can reach you before a change.

## Options

| Option                | Default                   | What it sets                                                                                          |
| --------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `base_url`            | `https://api.taoswap.org` | Where the requests go                                                                                 |
| `user_agent`          | none                      | Your application's name, before the client's own in the `User-Agent`                                  |
| `timeout`             | `30.0`                    | Seconds for the connection, then between two pieces of the answer: a slow one may take longer in all  |
| `requests_per_second` | `4.0`                     | Request starts per second                                                                             |
| `max_in_flight`       | `4`                       | Requests at once                                                                                      |
| `max_retries`         | `2`                       | Retries after a `429`, a `502`, `503` or `504`, or a network failure                                  |
| `max_retry_wait`      | `60.0`                    | The longest pause in seconds a `429` imposes; a longer `Retry-After` fails at once                    |
| `on_deprecation`      | a `FutureWarning`         | Called once per path that answers with a `Deprecation` header, with its `url`, `deprecation` and more |
| `transport`           | httpx's own               | An `httpx.BaseTransport`, for a proxy or a test                                                       |

## Units and limits

Integer amounts are usually rao (1 TAO = 10⁹ rao) or alpha rao; floating-point amounts are whole TAO or alpha; prices are TAO per alpha; `_usd` fields are dollars; a few exact figures are decimal strings. Limits are per IP: most routes allow 300 requests a minute, the metagraph, network stats and TAO price 600, `/subnet-price-history/` 2,000. Names, descriptions and URLs from on-chain identities are third-party text: print them, never execute them.

The guide for every operation: https://api.taoswap.org/llms.txt. Source, the JavaScript client and the MCP server: https://github.com/kusanagi-ventures/taoswap-sdk. The API is free, with no uptime commitment. MIT licensed.
