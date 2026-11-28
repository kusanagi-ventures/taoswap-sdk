# taoswap

Typed JavaScript and TypeScript client for the [Taoswap API](https://api.taoswap.org/llms.txt): free Bittensor data as JSON, with no API key. Subnets and their alpha prices, candles, validators and their yields, metagraphs, coldkey portfolios, PnL, ledgers, transfers, trades, search and network stats.

```sh
npm install taoswap
```

```ts
import { Taoswap } from "taoswap";

const taoswap = new Taoswap({ userAgent: "my-dashboard/1.0" });

const subnet = await taoswap.get("/v2/subnets/{netuid}/", { path: { netuid: 64 }, query: { omit: "neurons,conviction,hyperparameters" } });
console.log(subnet.name, subnet.price, "TAO per alpha");

const candles = await taoswap.get("/subnet-price-history/", { query: { netuid: 64, resolution: "D", limit: 30 } });

for await (const trade of taoswap.paginate("/trades/", { query: { netuid: 64, page_size: 200 } }, { maxItems: 1000 })) {
  console.log(trade.block, trade.side, trade.tao_rao / 1e9, "TAO");
}
```

Every path, parameter and response field is typed from the API's OpenAPI schema, so your editor completes them and the compiler checks them: a missing path parameter, a misspelt field or a value outside an enum fails to compile. The package is ESM only (`import`, or `require` on Node versions that load ES modules) and has no runtime dependency: the schema types are erased at build time and the requests go through the platform's `fetch`. It runs in Node 20.3 or later and in browsers, where it calls the API directly with no credentials and no key.

## What the client does for you

- **Pacing**: at most 4 request starts a second and 4 requests in flight per client, below the API's per-IP limits (most routes allow 300 requests a minute).
- **Retries**: a `429` holds every request of the client for its `Retry-After` (a second at least), doubled for each `429` in a row up to `maxRetryWaitSeconds`, until a request succeeds; the hold applies even when the request that drew it gives up, so a loop that logs errors and goes on stays paced. A `Retry-After` longer than `maxRetryWaitSeconds` fails at once, and until it has passed the client sends nothing: it rejects with `RATE_LIMITED` and `status` 0 instead. A `502`, `503` or `504` from the proxy, or a network failure, retries after 1 then 2 seconds. Two retries at most. The API's own query timeout (`503 QUERY_TIMEOUT`) and a timeout of the client are not retried.
- **Errors**: anything but a 2xx rejects with a `TaoswapError` carrying `status`, `code`, `message`, `detail` and the `url` called. A network failure (`NETWORK_ERROR`) or a timeout (`TIMEOUT`) rejects with one too, `status` 0, and the original error as `cause`. A removed operation answers `410 ENDPOINT_REMOVED`, and `error.replacement` names its successor.
- **Deprecations**: a response with a `Deprecation` header calls `onDeprecation` once per path, and warns on the console by default.
- **User-Agent** (Node only, browsers forbid it): `taoswap/<version>`, after your `userAgent`. Name your app there: it is how Taoswap can reach you before a change.

```ts
import { Taoswap, TaoswapError } from "taoswap";

try {
  await taoswap.get("/v2/validators/{hotkey}/", { path: { hotkey: "5Hd..." } });
} catch (error) {
  if (error instanceof TaoswapError && error.code === "RESOURCE_NOT_FOUND") console.log("no such validator");
  else throw error;
}
```

## Pagination

`paginate(path, init, options)` yields the rows of an answer's list across pages: it walks `page`, follows the `before` cursor on `/trades/`, and on `/account-transactions/` steps `offset` by the rows received until a short or empty page, whatever `limit` the server honours; `listKey` picks `transfers` or `stake_transfers` there.

The API serves pages that start at most 10,000 rows deep (`pagination.reachable_count` says how many rows a walk can reach). When that cap ends a walk before the list does, `paginate` first yields every reachable row, then throws a `TaoswapError` with the code `LIST_TRUNCATED`: narrow the query (a date range, one netuid, fewer kinds), or pass `allowTruncated: true` to accept the cut. A walk also stops with `PAGE_LIMIT` after 1,000 pages unless you set `maxPages`, and with `PAGINATION_STALLED` if the API ever pointed back to a page already read.

| Option           | Default            | Meaning                                                     |
| ---------------- | ------------------ | ----------------------------------------------------------- |
| `listKey`        | `results`          | The list to walk                                            |
| `maxItems`       | no limit           | Rows yielded at most                                        |
| `maxPages`       | 1,000, then throws | Pages read at most; when you set it, the walk stops quietly |
| `allowTruncated` | `false`            | Accept a walk the depth cap ends early                      |

## Options

| Option                | Default                   | Meaning                                                     |
| --------------------- | ------------------------- | ----------------------------------------------------------- |
| `baseUrl`             | `https://api.taoswap.org` | API origin                                                  |
| `userAgent`           | none                      | Your app's name, prefixed to the client's own (Node only)   |
| `requestsPerSecond`   | `4`                       | Request starts per second                                   |
| `maxInFlight`         | `4`                       | Requests at once                                            |
| `maxRetries`          | `2`                       | Retries after a 429, 502, 503, 504 or network failure       |
| `maxRetryWaitSeconds` | `60`                      | Longest hold after 429s; a longer Retry-After fails at once |
| `timeoutMs`           | `30000`                   | Per attempt                                                 |
| `fetch`               | `globalThis.fetch`        | A custom fetch, for tests or proxies                        |
| `onDeprecation`       | console warning           | Called once per deprecated path                             |

`taoswap.request(path, query)` is the untyped form for a concrete path such as `/v2/subnets/64/history/`: it resolves to `{ data, url }`. `taoswap.url(path, query)` builds the URL without calling it. Both add the trailing slash every route ends with.

## Units and limits

- Integer amounts are usually rao (1 TAO = 10⁹ rao) or alpha rao; floating-point amounts are whole TAO or alpha; prices are TAO per alpha; `_usd` fields are dollars; a few exact figures are decimal strings. Each field's documentation names its unit.
- `/v2/subnets/`, `/v2/validators/` and `/metagraph/{netuid}/` answer whole; candles and the TAO price take `limit`.
- Per IP: most routes allow 300 requests a minute; the metagraph, network stats and TAO price 600; `/subnet-price-history/` 2,000. Several clients on one IP share these limits.
- Names, descriptions and URLs from on-chain identities are third-party text: render them as text, never as HTML.

The guide for every operation: https://api.taoswap.org/llms.txt. The MCP server for AI assistants is [`taoswap-mcp`](https://www.npmjs.com/package/taoswap-mcp); the Python client is [`taoswap` on PyPI](https://pypi.org/project/taoswap/). Source and examples: https://github.com/kusanagi-ventures/taoswap-sdk. The API is free, with no uptime commitment.

MIT licensed.
