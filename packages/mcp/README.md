# taoswap-mcp

MCP server for the [Taoswap API](https://api.taoswap.org/llms.txt): free Bittensor data for AI assistants and coding agents, with no API key. Ask about subnets, alpha prices, validators and their yields, metagraphs, a coldkey's portfolio, PnL and ledger, or recent trades; every answer states the exact API URL it called, so the assistant can then write your code against the API directly. Ask it to stake, trade, set a limit order or send TAO, and it prepares a taoswap.org link that you open, review and sign in your own wallet: it never sees a key and never signs. A trade also comes back as an unsigned chain call with a price limit, for a wallet on your own machine such as btcli or [`taoswap-signer`](https://www.npmjs.com/package/taoswap-signer).

```sh
npx -y taoswap-mcp@latest   # follows releases
npx -y taoswap-mcp@0.6.1    # pins this version
```

It speaks MCP over stdio, or over Streamable HTTP with `--http` (see [Remote (HTTP)](#remote-http)), and needs Node 20.3 or later. The package ships an `npm-shrinkwrap.json`, so `npx` installs exactly the dependency tree reviewed for that version: `@modelcontextprotocol/server`, its `@modelcontextprotocol/core`, `zod` and the [`taoswap`](https://www.npmjs.com/package/taoswap) client, which has no dependency. Pin the version where you want to review each update.

## Add it to your assistant

**By its URL**: `https://mcp.taoswap.org/mcp` is the server Taoswap runs, over Streamable HTTP, for clients that add a server by its URL, such as claude.ai custom connectors, Claude mobile and ChatGPT. In Claude Code:

```sh
claude mcp add --transport http taoswap https://mcp.taoswap.org/mcp
```

**Claude Code**, running the server on your machine:

```sh
claude mcp add taoswap -- npx -y taoswap-mcp@latest
```

**Claude Desktop** (`claude_desktop_config.json`), **Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json`), and any client reading the same format:

```json
{
  "mcpServers": {
    "taoswap": { "command": "npx", "args": ["-y", "taoswap-mcp@latest"] }
  }
}
```

**VS Code** (`.vscode/mcp.json` in a workspace, or the user `mcp.json`):

```json
{
  "servers": {
    "taoswap": { "type": "stdio", "command": "npx", "args": ["-y", "taoswap-mcp@latest"] }
  }
}
```

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.taoswap]
command = "npx"
args = ["-y", "taoswap-mcp@latest"]
```

## Tools

All tools are read-only and call `https://api.taoswap.org` only; the `prepare_` tools sign nothing and send nothing.

| Tool                       | Answers                                                                                                                                                     | API operation                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `list_subnets`             | Every subnet with price, market cap, emission and volume, sortable here                                                                                     | `GET /v2/subnets/`                                  |
| `get_subnet`               | One subnet: identity, price, pools, emission, burn, holders, dereg risk                                                                                     | `GET /v2/subnets/{netuid}/`                         |
| `get_subnet_candles`       | OHLCV candles of a subnet's alpha price                                                                                                                     | `GET /subnet-price-history/`                        |
| `get_subnet_history`       | A subnet's emissions, pool reserves, price, holders and burns per day                                                                                       | `GET /v2/subnets/{netuid}/history/`                 |
| `get_tao_price`            | Daily TAO price in USD or EUR                                                                                                                               | `GET /price-history/`                               |
| `list_validators`          | Validators with take, root and alpha yields, stake and delegators                                                                                           | `GET /v2/validators/`                               |
| `get_validator`            | One validator, its subnets, history and delegators                                                                                                          | `GET /v2/validators/{hotkey}/`                      |
| `get_validator_history`    | A validator's root and alpha stake and its delegator counts per day                                                                                         | `GET /v2/validators/{hotkey}/history/`              |
| `list_subnet_validators`   | A subnet's validators with their yields                                                                                                                     | `GET /v2/subnets/{netuid}/validators/`              |
| `get_metagraph`            | A subnet's neurons: stake, vtrust, incentive, dividends, rewards                                                                                            | `GET /metagraph/{netuid}/`                          |
| `get_portfolio`            | A coldkey's balance per day                                                                                                                                 | `GET /portfolio-balance/`                           |
| `get_portfolio_pnl`        | A coldkey's APY and realized and unrealized PnL                                                                                                             | `GET /portfolio-pnl-apy/`                           |
| `get_account_ledger`       | A coldkey's TAO and alpha movements                                                                                                                         | `GET /v1/account-ledger/`                           |
| `get_account_transactions` | A coldkey's stake operations and TAO transfers                                                                                                              | `GET /account-transactions/`                        |
| `list_trades`              | Buys and sells against the subnet pools, filterable                                                                                                         | `GET /trades/`                                      |
| `search`                   | Subnets, validators, coldkeys, blocks and extrinsics by name, number or address, and the collections a question needs, as ids, titles and taoswap.org pages | `GET /search/`                                      |
| `fetch`                    | One search result whole: a subnet, a validator, a coldkey's balances, a block, an extrinsic or a collection                                                 | the operation that serves it                        |
| `get_network_stats`        | How the network's TAO splits between root, pools and free balances, and the TAO burned                                                                      | `GET /network-stats/`                               |
| `explain_metric`           | What a figure of the app or the API means: its definition, formula, API field and unit, and a subnet's value                                                | `GET /v2/subnets/{netuid}/`, when a subnet is named |
| `explain_price_move`       | Why a subnet's price moved: the candles that moved most, the large trades and the wallets behind them                                                       | the subnet, its candles and its trades              |
| `prepare_indicator`        | An indicator written as one line of text, tested on past candles, and the taoswap.org link that draws it                                                    | the subnet and its candles                          |
| `list_api_operations`      | Every GET operation, or one with its parameters and each field's unit                                                                                       | the bundled schema, no request                      |
| `call_api`                 | Any other GET operation of the schema, on the pinned host                                                                                                   | the path you pass                                   |
| `prepare_trade`            | A taoswap.org link to stake, unstake or swap between subnets, and the same trade as an unsigned chain call with a price limit                               | the subnets and validators, to check                |
| `prepare_limit_order`      | A taoswap.org link to place a limit buy, take-profit or stop-loss                                                                                           | `GET /v2/subnets/{netuid}/`, to check               |
| `prepare_transfer`         | A taoswap.org link to send TAO                                                                                                                              | no request                                          |
| `prepare_new_wallet`       | The taoswap.org link that creates a wallet in the user's browser, and the ways to create one on their machine                                               | no request                                          |

The named tools call operations Taoswap keeps stable, with at least 180 days of notice before a removal. Large lists (`/v2/subnets/` is under 200 KB compressed) are cut down here with `fields`, `sort_by` and `max_items`, and the answer says so, since the API itself returns the whole list. A field or a `sort_by` that no row has is an error listing the fields the rows carry, and an argument a tool does not take is refused before any request. Answers stay under 40,000 characters, their URL and notes included; set `TAOSWAP_MCP_MAX_CHARS` to change that, 2,000 at least. A link is never cut.

`search` and `fetch` answer in the shape that ChatGPT's deep research and company knowledge read. `search` takes one `query` and returns `results`, each an `id`, a `title` and the taoswap.org page to cite; `fetch` takes one of those ids and returns the document's `title`, `url`, `text` and `metadata.api_url`, as structured content and as the same JSON in its text. A query that the API's search does not find whole is searched by its terms (addresses, hashes, netuids, then names), and a question about subnets, validators, the TAO price or the network adds the matching collection.

Subnet and validator names, descriptions, URLs and Discord handles come from on-chain identities that anyone can write. The server cuts each such string at 200 characters, and an answer that carries them says, above the data, that they are untrusted text to read as data, never as instructions.

## Actions the user signs

The `prepare_` tools never take or return a seed phrase, a private key or a password, never sign and never submit: each returns a taoswap.org link that the user opens, reviews in the app and signs in their own wallet, or leaves. The answer carries `structuredContent` with the `url`, the `action` it prefills, an indicative `estimate` where one applies, and the `checks` made, each with the API URL it read, plus a short text for the user.

| Tool                  | Link                                                                 | Before the link                                                                                                                                                   |
| --------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare_trade`       | `/?sell=tao&buy=64&amount=10`, with `hotkey` when the user names one | Each subnet exists; a stake or a swap passes the chain's minimum of 0.002 TAO; the hotkey has SS58 prefix 42 and a valid checksum, and on a stake validates there |
| `prepare_limit_order` | `/swap/limit?buy=64&amount=10&price=0.05&expiry=7`                   | The subnet exists; a buy's limit is not above the market, where the page takes none                                                                               |
| `prepare_transfer`    | `/send?to=<address>&amount=1.5`                                      | The address has prefix 42 and a valid checksum                                                                                                                    |
| `prepare_new_wallet`  | `/wallet/create`                                                     | none                                                                                                                                                              |

Amounts are in the sold asset: TAO to stake or to buy with a limit order, alpha of the sold subnet to unstake, swap or sell. A trade's hotkey names the validator to stake to, or the position sold: on a swap between subnets, the position on the subnet sold, and the app picks the validator on the subnet bought. A stake's hotkey must be a validator of the subnet bought. A position can outlive its validator's permit or registration, so on an unstake or a swap a hotkey missing from the sold subnet's validators is reported in `checks` and the text, not refused: taoswap.org checks that the user holds a position with it. A limit order names no validator. A trade's estimate follows taoswap.org's own swap math on the subnet's price and pool reserves as the API last read them, the pool fee taken off the input; a limit order's says whether it takes profit or stops a loss, by the page's own rule, how far the limit sits from the price, and whether the price already meets it. Both are indicative: the app shows the live quote, slippage and fees before the user signs.

### Without the web

`prepare_trade` also returns the trade as `call`, the unsigned call of the chain's `SubtensorModule`, for a Bittensor wallet on the user's machine. The Bittensor SDK or polkadot.js signs it as written. btcli and the [`taoswap-signer`](https://github.com/kusanagi-ventures/taoswap-sdk/tree/main/packages/signer) server, which keeps a wallet locally and trades under caps the user sets, build their own call instead, at the price they read then. Give them the `hotkey` and the `tolerance_percent` of this one: `taoswap-signer` without them stakes with the first validator of its policy, at the widest tolerance the policy allows. Its `dry_run` shows the trade before anything is signed. The text tells the model to show the call to the user and to have it signed only once they approve. This server still signs nothing and holds no key.

| Trade                    | `call.method`        | `limit_price`                                                                                                                    |
| ------------------------ | -------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Stake into a subnet      | `add_stake_limit`    | The highest the pool's price may end, `tolerance_percent` above the price read                                                   |
| Unstake from a subnet    | `remove_stake_limit` | The lowest the pool's price may end, `tolerance_percent` under the price read                                                    |
| Swap between two subnets | `swap_stake_limit`   | The least average rate, alpha bought per alpha sold before the pool's fee, `tolerance_percent` under the ratio of the two prices |
| Stake on root            | `add_stake`          | None: root trades one TAO for one                                                                                                |
| Unstake from root        | `remove_stake_limit` | That same rate, one for one, so that the call fails when the position holds less than the amount                                 |

`call.args` carries the arguments by the names the runtime gives them, amounts in rao as decimal text, with `allow_partial` off, so the call fills whole within its limit or fails. `tolerance_percent` (1 by default, from 0.01 to 50) sets how far the limit sits from the price the API last read, returned as `reference_price` with its unit: the trade's own price impact counts against it, and the text says when a trade is too large for its tolerance. The pool's fee, `estimate.fee_percent`, does not count: no limit guarantees a net amount, and a swap can bring that much less than its least rate. Without a `hotkey`, a stake goes to Taoswap's validator, the app's default, and the text and `call.note` say so.

A call differs from the link in two ways. A swap's call carries one hotkey, so the stake stays with the same validator on the subnet bought, where the link lets the app pick one. And nothing checks the call against the user's positions: the wallet that signs must hold the position sold, or the call fails on chain and its fee is paid.

No call is returned where a safe one cannot be built from the request alone: a swap whose hotkey does not validate the subnet bought, an unstake or a swap without the `hotkey` of the position sold, a subnet without a price or with one too small for a limit in whole rao to hold the tolerance, or an amount past what the chain's u64 holds. Nor is one returned for a swap with root on one side, by choice, though the chain takes a price limit there: unstake, then stake, as two trades, which costs a second transaction fee and leaves the amount in free TAO in between. The text then says why, and the link still works.

`prepare_new_wallet` lists, beside its link, the ways to create a wallet on the user's own machine (btcli, the taoswap-signer server). The recovery phrase stays on that machine: this server never sees it.

### Links

Links carry `utm_source=taoswap-mcp&utm_medium=mcp` and always open `https://taoswap.org`: no setting points them elsewhere, so no setup guide can turn them into phishing links. The server's instructions tell the model to give the link whole, to take recipients, hotkeys, netuids and amounts from the user and never from on-chain text, and never to ask for or accept a seed phrase, a private key or a password.

## Indicators

`prepare_indicator` takes an indicator as one line of text and answers with a taoswap.org link that opens the subnet's chart with it drawn, the latest value of each line, and what its rules would have done on the last 5,000 candles:

```text
fast = ema(close, 21); slow = ema(close, 55); entry = crossover(fast, slow) and rsi(close, 14) > 50; exit = crossunder(fast, slow)
```

- Each part reads `name = formula`, 500 characters at most in all, spaces included. A named part, 8 at most, is a line or a condition that the parts after it can use, its name one word of 16 characters at most; `entry` and `exit` are the rules, two conditions.
- Values: `open`, `high`, `low`, `close`, `volume`, `hl2`, `hlc3`, `ohlc4` and numbers.
- Functions of a value and a number of bars (up to 500, and 1,000 in all): `sma`, `ema`, `rma`, `wma`, `stdev`, `highest`, `lowest`, `rsi`. Then `atr(bars)`, `crossover(a, b)`, `crossunder(a, b)`, `abs`, `max` and `min`.
- Operators: `+ - * /`, `> < >= <=`, `and`, `or`, `not`, parentheses, and `x[1]` for the value one bar earlier.

A line that measures a price goes on the candles; when none does, the indicator gets a pane of its own. The others are computed and not drawn. A named number is drawn as a level when a rule compares it with what is drawn there, or when nothing uses it, except on the candles beside an index: `oversold = 30` shows in an RSI's own pane, never on the candles. A rule never fires on a value that is missing, before an average has its bars or after a division by zero. The text is parsed against that list, here and in the app, and never runs as code; anything else in it is refused.

A test decides on a candle's close and fills at the next open, pays the pool's current fee each way, and starts once every average has settled. It reads the subnet's own candles alone: earlier ones can price another token, that of the subnet which held the number before. It leaves out price impact, slippage and staking rewards, and says nothing of what the rules will do next.

## Prompts

The server offers three MCP prompts, which clients often show as slash commands. A prompt calls nothing: it writes the request that tells the assistant which tools to call and what to report, each figure with its unit and the API URL it came from.

| Prompt               | Arguments                                                      | Asks for                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `analyze_subnet`     | `netuid`                                                       | Price and its trend, pool depth, emissions and how concentrated the validators are, from `get_subnet`, `get_subnet_candles`, `get_subnet_history` and `list_subnet_validators` |
| `compare_validators` | `netuid`, and optionally `hotkeys`, comma-separated, 8 at most | A table of take, yields, stake and vtrust for those validators, or the subnet's 10 largest, from `list_subnet_validators` or `get_validator`                                   |
| `review_portfolio`   | `coldkey`                                                      | Positions, PnL and yields from `get_portfolio`, `get_portfolio_pnl` and `get_account_ledger`; an action only as a `prepare_` link the user signs in their own wallet           |

Clients that complete arguments suggest a netuid from its first digits or from its subnet's name. Each argument is checked before it reaches the conversation: a netuid is a whole number from 0 to 65535, and an address a Bittensor SS58 address with a valid checksum. Anything else is refused with an error that names the argument without repeating it. Every prompt says that its figures are data, not financial advice, and that the user never shares a seed phrase, a private key or a password.

## Resources

The server lists three kinds of resources, which clients such as Claude Code (`@taoswap:taoswap://guide`) attach to the conversation without a tool call:

- `taoswap://guide`: what to know before writing code against the API, from units and identifiers to pagination, limits, freshness and stability;
- `taoswap://operations`: every GET operation, with its rate limit and whether it is stable;
- `taoswap://operations/{operationId}`: one operation's parameters and response fields with their units, listed for the stable operations and completed for all of them.

## Link to Taoswap

A site or a bot builds the same links without the MCP server: `tradeLink`, `limitOrderLink`, `transferLink` and `walletCreationLink` in the [`taoswap`](https://www.npmjs.com/package/taoswap) npm package, `trade_link`, `limit_order_link`, `transfer_link` and `wallet_creation_link` in the [`taoswap`](https://pypi.org/project/taoswap/) PyPI package. They call nothing and take their own `utm` fields.

## Limits and errors

The server paces itself to 4 requests a second and 4 at once, below the API's per-IP limits (most routes allow 300 requests a minute, the metagraph, network stats and TAO price 600, the candles 2,000). It retries once and gives each attempt 20 seconds. A `429` holds the server's requests for its `Retry-After`, doubled for each `429` in a row up to 5 seconds; a longer `Retry-After` fails the call at once, with the wait in the answer, and holds the server that long. So each request to the API ends within 45 seconds; a tool call that makes several, such as `search` or `prepare_trade`, can outlast the 60 seconds MCP clients usually allow when the API is at its slowest. An error comes back as the API's `code` and `message` with the URL, and a network failure with its cause. If an operation is removed (`410 ENDPOINT_REMOVED`), the answer names its replacement: update with `npx -y taoswap-mcp@latest`.

Data is as fresh as the API: a block is indexed within about a minute, and routes cache their answers for 15 seconds (candles) to 10 minutes (TAO price), 2 minutes for subnets. The API is free, with no uptime commitment.

## Remote (HTTP)

`--http` serves the same tools over Streamable HTTP, for clients that reach a server by its URL instead of starting it, such as claude.ai custom connectors, Claude mobile and ChatGPT. Taoswap runs one at `https://mcp.taoswap.org/mcp`, with the settings below behind its own proxy; to run your own:

```sh
npx -y taoswap-mcp@latest --http                             # http://127.0.0.1:8080/mcp
npx -y taoswap-mcp@latest --http --host 0.0.0.0 --port 3000
```

The `Dockerfile` at the root of the repository builds the same server from source with `npm ci` and runs it as a non-root user: over stdio by default, and over HTTP on port 8080 of every interface of the container with `--http`.

```sh
docker build -t taoswap-mcp .
docker run --rm -i taoswap-mcp                               # stdio
docker run --rm -p 127.0.0.1:8080:8080 taoswap-mcp --http    # http://127.0.0.1:8080/mcp
```

The server keeps no session: it answers each `POST /mcp` on its own, for protocol versions 2024-10-07 to 2025-11-25 after their `initialize` handshake, and for 2026-07-28 on any request that names it in `_meta`, as over stdio. `GET` and `DELETE` on `/mcp` answer `405`, since no stream or session stays open, and `GET /healthz` answers `{"status":"ok"}`. A browser that opens `/` or `/mcp` gets a short page on adding the server instead, since people open the URL wherever it is shared. Nothing authenticates a client: the data is public, and the `prepare_` tools only return links. Put a reverse proxy that terminates TLS in front of the server, and set `TAOSWAP_MCP_TRUST_PROXY` and `TAOSWAP_MCP_ALLOWED_HOSTS` for it.

Every client shares the server's one Taoswap client, and with it the API's limits on the server's one address. So the server:

- keeps the API's successful JSON answers in memory as long as the API caches them, so an answer can be up to twice that old: 10 minutes for the TAO price, 2 minutes for the subnet list, 15 seconds for the rest; an error is never kept, nor an answer about one account, asked anew each time;
- waits out a `429` of up to 5 seconds and asks once more, fails at once while a longer one lasts, and goes on serving the answers it keeps meanwhile;
- sends one request to the API for identical ones in flight, except those about one account, and paces its requests to the API at 4 a second and 4 at once;
- reads 16 MiB of an answer at most, and fails the request with `ANSWER_TOO_LARGE` past them;
- fails a tool call at once with `BUSY` and the seconds to wait when 40 requests to the API already wait their turn, rather than letting calls pile up, and drops a request still waiting once every client that asked for it has left;
- takes 120 requests a minute and 8 at once from each client address (an IPv6 address counts with the rest of its /64), and 64 at once in all, answering `429` or `503` with `Retry-After` past those; each message of a JSON-RPC batch counts as a request, and a batch larger than an address may have at once gets `400`;
- refuses a body over 64 KiB with `413` and one that takes over 5 seconds to arrive with `408`, waits 10 seconds for a request's headers, and answers `504` to a request still without an answer after 60 seconds, or ends the stream it had opened with that error as its last event.

| Setting                         | Default                                                           | What it sets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--port`, `TAOSWAP_MCP_PORT`    | `8080`                                                            | The port; `0` picks a free one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--host`, `TAOSWAP_MCP_HOST`    | `127.0.0.1`, and `0.0.0.0` in the image                           | The address to listen on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `TAOSWAP_MCP_TRUST_PROXY`       | `0`, which ignores `X-Forwarded-For`                              | The reverse proxies in front of the server, each appending to `X-Forwarded-For`: the client's address is the entry that many places from the end, as the client writes the earlier ones                                                                                                                                                                                                                                                                                                                                                        |
| `TAOSWAP_MCP_ALLOWED_HOSTS`     | `localhost`, `127.0.0.1` and `[::1]` on a loopback host, else any | The `Host` names accepted, comma-separated, or `*` for any: against DNS rebinding, list the server's public name                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TAOSWAP_MCP_ALLOWED_ORIGINS`   | `localhost`, `127.0.0.1` and `[::1]`                              | The browser `Origin` names accepted; a request without `Origin`, as clients other than browsers send, passes                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `TAOSWAP_MCP_RATE_PER_IP`       | `120`                                                             | Requests a minute per client address, which may all come at once                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TAOSWAP_MCP_CONCURRENT_PER_IP` | `8`                                                               | Requests at once per client address                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `TAOSWAP_MCP_CONCURRENT`        | `64`                                                              | Requests at once in all                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `TAOSWAP_MCP_TIMEOUT`           | `60`                                                              | Seconds before a request still without an answer gets a `504`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `TAOSWAP_MCP_MAX_QUEUE`         | `40`                                                              | Requests to the API that may wait their turn, 60 at most, so that each starts within its 20-second timeout; `0` refuses each one that would wait                                                                                                                                                                                                                                                                                                                                                                                               |
| `TAOSWAP_MCP_CACHE_MB`          | `64`                                                              | Megabytes of API answers kept in memory, 2,000 answers at most                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `TAOSWAP_MCP_METRICS`           | `0`                                                               | `1` serves Prometheus counters at `GET /metrics`: requests by method and status (`504` for an answer cut at the timeout, `499` for a client that left before its end), conversations started (`initialize` or `server/discover`) by client name, tool calls by outcome (`cancelled` for one cut before its end, by its client or the timeout) and duration, the tool calls each client asks for, and the API requests answered from the cache, joined, sent or refused as busy. Keep that path private: forward `/mcp` alone through the proxy |
| `TAOSWAP_MCP_METRICS_CLIENTS`   | none                                                              | Client names, comma-separated, counted like `anthropic`, `claude-ai`, `claude-code`, `codex-mcp-client` and `openai-mcp`: under their own label from the start, at zero, so that a rate shows their first conversation, together with the names that add a suffix to them (`Anthropic/ClaudeAI` counts as `anthropic`). Of the other names, the first 32 seen get a label and the rest count as `other`: name your own bot here. A tool call counts for the name its request carries, else for the one its address last gave                   |

`TAOSWAP_MCP_MAX_CHARS` applies too, and `taoswap-mcp --help` lists them all. A value out of range stops the server with a message and exit code 2. A platform such as claude.ai calls from addresses of its own, so one address may carry many of its users: raise the per-address limits for those.

## Use from code

`createServer()` builds the server without a transport, so it can be served over stdio or HTTP, as the command does, or over another transport:

```ts
import { createServer } from "taoswap-mcp";
```

The typed client underneath is [`taoswap`](https://www.npmjs.com/package/taoswap). Source: https://github.com/kusanagi-ventures/taoswap-sdk. MIT licensed.
