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

Answers are plain dicts, exactly as the API serves them. Python 3.10 or later; one dependency, `httpx`.

## Methods

`get(path, **params)` calls any GET operation: `{name}` placeholders in the path take the parameter of that name, quoted, the rest become the query, `None` is dropped, lists are joined with commas and a trailing underscore spells a Python keyword (`from_=` sends `from=`). A missing trailing slash is added, as every route ends with one. `url(path, **params)` returns the URL without calling it.

`paginate(path, *, list_key=None, max_items=None, max_pages=None, allow_truncated=False, **params)` yields each row of the answer's list: it walks `page`, follows the `/trades/` `before` cursor, and on `/account-transactions/` steps `offset` by the rows received until a short or empty page, whatever `limit` the server honours; `list_key` picks `transfers` or `stake_transfers` there. The API serves pages that start at most 10,000 rows deep (`pagination.reachable_count`); when that cap ends a walk before the list does, `paginate` first yields every reachable row, then raises `TaoswapError` with the code `LIST_TRUNCATED`. Narrow the query (a date range, one netuid, fewer kinds), or pass `allow_truncated=True` to accept the cut. Without `max_pages`, a walk raises `PAGE_LIMIT` after 1,000 pages; it raises `PAGINATION_STALLED` if the API ever points back to a page already read.

One method per stable operation, each passing its keyword arguments as query parameters:

| Method                      | Operation                              |
| --------------------------- | -------------------------------------- |
| `subnets()`                 | `GET /v2/subnets/`                     |
| `subnet(netuid)`            | `GET /v2/subnets/{netuid}/`            |
| `subnet_history(netuid)`    | `GET /v2/subnets/{netuid}/history/`    |
| `subnet_validators(netuid)` | `GET /v2/subnets/{netuid}/validators/` |
| `subnet_candles(netuid)`    | `GET /subnet-price-history/`           |
| `tao_price()`               | `GET /price-history/`                  |
| `validators()`              | `GET /v2/validators/`                  |
| `validator(hotkey)`         | `GET /v2/validators/{hotkey}/`         |
| `validator_history(hotkey)` | `GET /v2/validators/{hotkey}/history/` |
| `metagraph(netuid)`         | `GET /metagraph/{netuid}/`             |
| `trades()`                  | `GET /trades/`                         |
| `portfolio(coldkey)`        | `GET /portfolio-balance/`              |
| `portfolio_pnl(coldkey)`    | `GET /portfolio-pnl-apy/`              |
| `ledger(coldkey)`           | `GET /v1/account-ledger/`              |
| `transactions(coldkey)`     | `GET /account-transactions/`           |
| `search(q)`                 | `GET /search/`                         |
| `network_stats()`           | `GET /network-stats/`                  |

These operations are stable: Taoswap gives at least 180 days of notice before removing one.

## What the client does for you

- **Pacing**: at most 4 request starts a second and 4 requests in flight per client, across threads, below the API's per-IP limits (most routes allow 300 requests a minute).
- **Retries**: a `429` holds every request of the client, across threads, for its `Retry-After` (a second at least), doubled for each `429` in a row up to `max_retry_wait` (60 seconds), until a request succeeds; the hold applies even when the request that drew it gives up, so a loop that logs errors and goes on stays paced. A `Retry-After` longer than `max_retry_wait` fails at once, and until it has passed the client sends nothing: it raises `RATE_LIMITED` with `status` 0 instead. A `502`, `503` or `504` from the proxy, or a network failure, retries after 1 then 2 seconds. Two retries at most; the API's own `QUERY_TIMEOUT` and a timeout of the client are not retried.
- **Errors**: `TaoswapError` carries `status`, `code`, `message`, `detail`, `url` and `retry_after`; on `410 ENDPOINT_REMOVED`, `error.replacement` names the successor. A network failure (`NETWORK_ERROR`) or a timeout (`TIMEOUT`) raises one too, `status` 0, with the httpx error as `__cause__`; an answer that is not JSON raises `INVALID_JSON`.
- **Deprecations**: a `Deprecation` header calls `on_deprecation` once per path, and emits a `FutureWarning` by default.
- **User-Agent**: `taoswap/<version>`, after your `user_agent`. Name your app there: it is how Taoswap can reach you before a change.

## Units and limits

Integer amounts are usually rao (1 TAO = 10⁹ rao) or alpha rao; floating-point amounts are whole TAO or alpha; prices are TAO per alpha; `_usd` fields are dollars; a few exact figures are decimal strings. Limits are per IP: most routes allow 300 requests a minute, the metagraph, network stats and TAO price 600, `/subnet-price-history/` 2,000. Names, descriptions and URLs from on-chain identities are third-party text: print them, never execute them.

The guide for every operation: https://api.taoswap.org/llms.txt. Source, the JavaScript client and the MCP server: https://github.com/kusanagi-ventures/taoswap-sdk. The API is free, with no uptime commitment. MIT licensed.
