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
- **Retries**: a `429` holds every request of the client for its `Retry-After` (a second at least), doubled for each `429` in a row up to `maxRetryWaitSeconds`, until a request succeeds; the hold applies even when the request that drew it gives up, so a loop that logs errors and goes on stays paced. A `Retry-After` longer than `maxRetryWaitSeconds` fails at once, and until it has passed the client sends nothing: it rejects with `RATE_LIMITED` and `status` 0 instead. A `502`, `503` or `504` from the proxy, or a network failure, even once the answer has begun to arrive, retries after 1 then 2 seconds. Two retries at most. The API's own query timeout (`503 QUERY_TIMEOUT`) and a timeout of the client are not retried.
- **Errors**: anything but a 2xx rejects with a `TaoswapError` carrying `status`, `code`, `message`, `detail` and the `url` called. A network failure (`NETWORK_ERROR`) or a timeout (`TIMEOUT`) rejects with one too, `status` 0, and the original error as `cause`. A removed operation answers `410 ENDPOINT_REMOVED`, and `error.replacement` names its successor. A redirect is never followed: it rejects with `REDIRECTED` and its `location` in `detail`, so no answer comes from another host.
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

`paginate(path, init, options)` yields the rows of an answer's list across pages: it follows the list's cursor where the API serves one (`before` on `/trades/`; `after` on a validator's or a subnet's `delegators` and on a fund's deposits and swaps), which a row that arrives meanwhile does not shift, else walks `page`, and on `/account-transactions/` steps `offset` by the rows received until a short or empty page, whatever `limit` the server honours; `listKey` picks `transfers` or `stake_transfers` there, `delegators` on a validator, and on a subnet asked with `delegators: true`, beside `omit: "neurons,conviction,hyperparameters"` so that no page repeats its metagraph.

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

`taoswap.request(path, query)` is the untyped form for a concrete path such as `/v2/subnets/64/history/`: it resolves to `{ data, url }`. `taoswap.url(path, query)` builds the URL without calling it. Both add the trailing slash every route ends with. An abort `signal`, among the options of `get` and `paginate` or in `request(path, query, { signal })`, rejects the request with the reason given to `abort`.

## Links to taoswap.org

A site or a bot can prepare an action as a taoswap.org link: the user opens it, reviews the prefilled form and signs in their own wallet. Nothing is signed or sent before they do, and no key or seed phrase leaves their wallet.

```ts
import { limitOrderLink, tradeLink, transferLink, walletCreationLink } from "taoswap";

tradeLink({ sell: "tao", buy: 64, amount: 10 }); // https://taoswap.org/?sell=tao&buy=64&amount=10
tradeLink({ sell: 64, buy: "tao", amount: "250.5", hotkey }, { utm: { source: "my-bot" } });
limitOrderLink({ side: "buy", netuid: 64, amount: 10, price: "0.05", expiryDays: 7 });
transferLink({ to: recipient, amount: "1.5" });
walletCreationLink();
```

| Builder              | Link                                                                | Amount                                                                                   |
| -------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `tradeLink`          | `/?sell=<tao, root or netuid>&buy=<tao, root or netuid>&amount=<x>` | In the sold asset: TAO, or alpha of the sold subnet; 6 decimals at most                  |
| `limitOrderLink`     | `/swap/limit?buy=<netuid>&amount=<x>&price=<p>&expiry=7`            | TAO for a buy, alpha for a sell, or `"all"` to sell a whole position; 6 decimals at most |
| `transferLink`       | `/send?to=<address>&amount=<x>`                                     | TAO, 6 decimals at most                                                                  |
| `walletCreationLink` | `/wallet/create`                                                    | none                                                                                     |

A trade sells `"tao"` (free TAO) or a subnet's alpha by netuid, 0 being root, which the link writes `root`: `sell: "tao"` stakes, `buy: "tao"` unstakes, two netuids swap. `hotkey` names the validator to stake to, or the one whose position is sold: on a swap between subnets, the position on `sell`, and the app picks the validator on `buy`. Without it, the app picks its preferred validator or the largest position. A limit order's price is in TAO per alpha, its expiry 1, 7 or 30 days (30 when left out), and `usd` may replace its amount. Every builder takes `{ appUrl, utm }`: `appUrl` is `https://taoswap.org` by default, and `utm` writes `utm_source`, `utm_medium`, `utm_campaign`, `utm_term` and `utm_content`.

The builders check formats only and call nothing: a netuid from 0 to 65535 (1 for a limit order), a positive amount within its decimals, and an address of 48 base58 characters starting with 5. A browser has no blake2b to verify an address's checksum: the Python builders and the MCP server verify it. Six decimals is the app's input precision, and taoswap.org refuses a link with more. A value out of format throws a `TypeError`. No builder knows which subnets exist: read the subnet from the API before you hand out its link, as the MCP server does.

## Units and limits

- Integer amounts are usually rao (1 TAO = 10⁹ rao) or alpha rao; floating-point amounts are whole TAO or alpha; prices are TAO per alpha; `_usd` fields are dollars; a few exact figures are decimal strings. Each field's documentation names its unit. JavaScript holds an integer exactly up to 2⁵³, in rao 9,007,199 TAO: past it, a value reads a few rao off, as `JSON.parse` leaves it.
- `/v2/subnets/`, `/v2/validators/` and `/metagraph/{netuid}/` answer whole; candles and the TAO price take `limit`.
- Per IP: most routes allow 300 requests a minute; the metagraph, network stats and TAO price 600; `/subnet-price-history/` 2,000. Several clients on one IP share these limits.
- Names, descriptions and URLs from on-chain identities are third-party text: render them as text, never as HTML.

The guide for every operation: https://api.taoswap.org/llms.txt. The MCP server for AI assistants is [`taoswap-mcp`](https://www.npmjs.com/package/taoswap-mcp); the Python client is [`taoswap` on PyPI](https://pypi.org/project/taoswap/). Source and examples: https://github.com/kusanagi-ventures/taoswap-sdk. The API is free, with no uptime commitment.

MIT licensed.
