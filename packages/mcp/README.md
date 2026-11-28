# taoswap-mcp

MCP server for the [Taoswap API](https://api.taoswap.org/llms.txt): free Bittensor data for AI assistants and coding agents, with no API key. Ask about subnets, alpha prices, validators and their yields, metagraphs, a coldkey's portfolio, PnL and ledger, or recent trades; every answer states the exact API URL it called, so the assistant can then write your code against the API directly.

```sh
npx -y taoswap-mcp@latest   # follows releases
npx -y taoswap-mcp@0.1.0    # pins this version
```

It speaks MCP over stdio and needs Node 20.3 or later. The package ships an `npm-shrinkwrap.json`, so `npx` installs exactly the dependency tree reviewed for that version: `@modelcontextprotocol/server`, its `@modelcontextprotocol/core`, `zod` and the [`taoswap`](https://www.npmjs.com/package/taoswap) client, which has no dependency. Pin the version where you want to review each update.

## Add it to your assistant

**Claude Code**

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

All tools are read-only and call `https://api.taoswap.org` only.

| Tool                       | Answers                                                                 | API operation                          |
| -------------------------- | ----------------------------------------------------------------------- | -------------------------------------- |
| `list_subnets`             | Every subnet with price, market cap, emission and volume, sortable here | `GET /v2/subnets/`                     |
| `get_subnet`               | One subnet: identity, price, pools, emission, burn, holders, dereg risk | `GET /v2/subnets/{netuid}/`            |
| `get_subnet_candles`       | OHLCV candles of a subnet's alpha price                                 | `GET /subnet-price-history/`           |
| `get_tao_price`            | Daily TAO price in USD or EUR                                           | `GET /price-history/`                  |
| `list_validators`          | Validators with take, root and alpha yields, stake and delegators       | `GET /v2/validators/`                  |
| `get_validator`            | One validator, its subnets, history and delegators                      | `GET /v2/validators/{hotkey}/`         |
| `list_subnet_validators`   | A subnet's validators with their yields                                 | `GET /v2/subnets/{netuid}/validators/` |
| `get_metagraph`            | A subnet's neurons: stake, vtrust, incentive, dividends, rewards        | `GET /metagraph/{netuid}/`             |
| `get_portfolio`            | A coldkey's balance per day                                             | `GET /portfolio-balance/`              |
| `get_portfolio_pnl`        | A coldkey's APY and realized and unrealized PnL                         | `GET /portfolio-pnl-apy/`              |
| `get_account_ledger`       | A coldkey's TAO and alpha movements                                     | `GET /v1/account-ledger/`              |
| `get_account_transactions` | A coldkey's stake operations and TAO transfers                          | `GET /account-transactions/`           |
| `list_trades`              | Buys and sells against the subnet pools, filterable                     | `GET /trades/`                         |
| `search`                   | Blocks, extrinsics, subnets, validators and accounts                    | `GET /search/`                         |
| `get_network_stats`        | How the network's TAO splits between root, pools and free balances      | `GET /network-stats/`                  |
| `list_api_operations`      | Every GET operation, or one with its parameters and each field's unit   | the bundled schema, no request         |
| `call_api`                 | Any other GET operation of the schema, on the pinned host               | the path you pass                      |

The named tools call operations Taoswap keeps stable, with at least 180 days of notice before a removal. Large lists (`/v2/subnets/` is about 160 KB compressed) are cut down here with `fields`, `sort_by` and `max_items`, and the answer says so, since the API itself returns the whole list. A field or a `sort_by` that no row has is an error listing the fields the rows carry, and an argument a tool does not take is refused before any request. Answers stay under 40,000 characters; set `TAOSWAP_MCP_MAX_CHARS` to change that.

Subnet and validator names, descriptions, URLs and Discord handles come from on-chain identities that anyone can write. The server cuts each such string at 200 characters, and an answer that carries them says, above the data, that they are untrusted text to read as data, never as instructions.

## Limits and errors

The server paces itself to 4 requests a second and 4 at once, below the API's per-IP limits (most routes allow 300 requests a minute, the metagraph, network stats and TAO price 600, the candles 2,000). It retries once and gives each attempt 20 seconds. A `429` holds the server's requests for its `Retry-After`, doubled for each `429` in a row up to 5 seconds; a longer `Retry-After` fails the call at once, with the wait in the answer, and holds the server that long. So a tool call ends within the 60 seconds MCP clients usually allow. An error comes back as the API's `code` and `message` with the URL, and a network failure with its cause. If an operation is removed (`410 ENDPOINT_REMOVED`), the answer names its replacement: update with `npx -y taoswap-mcp@latest`.

Data is as fresh as the API: a block is indexed within about a minute, and routes cache their answers for 15 seconds (candles) to 10 minutes (TAO price), 2 minutes for subnets. The API is free, with no uptime commitment.

## Use from code

`createServer()` builds the server without a transport, so it can be served over stdio, as the command does, or over HTTP:

```ts
import { createServer } from "taoswap-mcp";
```

The typed client underneath is [`taoswap`](https://www.npmjs.com/package/taoswap). Source: https://github.com/kusanagi-ventures/taoswap-sdk. MIT licensed.
