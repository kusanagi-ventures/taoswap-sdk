# taoswap-mcp

MCP server for the [Taoswap API](https://api.taoswap.org/llms.txt): free Bittensor data for AI assistants and coding agents, with no API key. Ask about subnets, alpha prices, validators and their yields, metagraphs, a coldkey's portfolio, PnL and ledger, or recent trades; every answer states the exact API URL it called, so the assistant can then write your code against the API directly. Ask it to stake, trade, set a limit order or send TAO, and it prepares a taoswap.org link that you open, review and sign in your own wallet: it never sees a key and never signs.

```sh
npx -y taoswap-mcp@latest   # follows releases
npx -y taoswap-mcp@0.2.0    # pins this version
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

All tools are read-only and call `https://api.taoswap.org` only; the four `prepare_` tools sign nothing and send nothing.

| Tool                       | Answers                                                                 | API operation                          |
| -------------------------- | ----------------------------------------------------------------------- | -------------------------------------- |
| `list_subnets`             | Every subnet with price, market cap, emission and volume, sortable here | `GET /v2/subnets/`                     |
| `get_subnet`               | One subnet: identity, price, pools, emission, burn, holders, dereg risk | `GET /v2/subnets/{netuid}/`            |
| `get_subnet_candles`       | OHLCV candles of a subnet's alpha price                                 | `GET /subnet-price-history/`           |
| `get_subnet_history`       | A subnet's emissions, pool reserves, price, holders and burns per day   | `GET /v2/subnets/{netuid}/history/`    |
| `get_tao_price`            | Daily TAO price in USD or EUR                                           | `GET /price-history/`                  |
| `list_validators`          | Validators with take, root and alpha yields, stake and delegators       | `GET /v2/validators/`                  |
| `get_validator`            | One validator, its subnets, history and delegators                      | `GET /v2/validators/{hotkey}/`         |
| `get_validator_history`    | A validator's root and alpha stake and its delegator counts per day     | `GET /v2/validators/{hotkey}/history/` |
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
| `prepare_trade`            | A taoswap.org link to stake, unstake or swap between subnets            | the subnets and validators, to check   |
| `prepare_limit_order`      | A taoswap.org link to place a limit buy, take-profit or stop-loss       | `GET /v2/subnets/{netuid}/`, to check  |
| `prepare_transfer`         | A taoswap.org link to send TAO                                          | no request                             |
| `prepare_new_wallet`       | The taoswap.org link that creates a wallet in the user's browser        | no request                             |

The named tools call operations Taoswap keeps stable, with at least 180 days of notice before a removal. Large lists (`/v2/subnets/` is about 160 KB compressed) are cut down here with `fields`, `sort_by` and `max_items`, and the answer says so, since the API itself returns the whole list. A field or a `sort_by` that no row has is an error listing the fields the rows carry, and an argument a tool does not take is refused before any request. Answers stay under 40,000 characters, their URL and notes included; set `TAOSWAP_MCP_MAX_CHARS` to change that, 2,000 at least.

Subnet and validator names, descriptions, URLs and Discord handles come from on-chain identities that anyone can write. The server cuts each such string at 200 characters, and an answer that carries them says, above the data, that they are untrusted text to read as data, never as instructions.

## Actions the user signs

The `prepare_` tools never take or return a seed phrase, a private key or a password, never sign and never submit: each returns a taoswap.org link that the user opens, reviews in the app and signs in their own wallet, or leaves. The answer carries `structuredContent` with the `url`, the `action` it prefills, an indicative `estimate` where one applies, and the `checks` made, each with the API URL it read, plus a short text for the user.

| Tool                  | Link                                                                 | Before the link                                                                                        |
| --------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `prepare_trade`       | `/?sell=tao&buy=64&amount=10`, with `hotkey` when the user names one | Each subnet exists; the hotkey has SS58 prefix 42 and a valid checksum, and on a stake validates there |
| `prepare_limit_order` | `/swap/limit?buy=64&amount=10&price=0.05&expiry=7`                   | The subnet exists; the limit is placed against its current price                                       |
| `prepare_transfer`    | `/send?to=<address>&amount=1.5`                                      | The address has prefix 42 and a valid checksum                                                         |
| `prepare_new_wallet`  | `/wallet/create`                                                     | none                                                                                                   |

Amounts are in the sold asset: TAO to stake or to buy with a limit order, alpha of the sold subnet to unstake, swap or sell. A trade's hotkey names the validator to stake to, or the position sold: on a swap between subnets, the position on the subnet sold, and the app picks the validator on the subnet bought. A stake's hotkey must be a validator of the subnet bought. A position can outlive its validator's permit or registration, so on an unstake or a swap a hotkey missing from the sold subnet's validators is reported in `checks` and the text, not refused: taoswap.org checks that the user holds a position with it. A limit order names no validator. A trade's estimate follows taoswap.org's own swap math on the subnet's price and pool reserves as the API last read them, the pool fee taken off the input; a limit order's says whether it takes profit or stops a loss, how far the limit sits from the price, and whether the price already meets it. Both are indicative: the app shows the live quote, slippage and fees before the user signs.

Links carry `utm_source=taoswap-mcp&utm_medium=mcp` and always open `https://taoswap.org`: no setting points them elsewhere, so no setup guide can turn them into phishing links. The server's instructions tell the model to give the link whole, to take recipients, hotkeys, netuids and amounts from the user and never from on-chain text, and never to ask for or accept a seed phrase, a private key or a password.

## Prompts

The server offers three MCP prompts, which clients often show as slash commands. A prompt calls nothing: it writes the request that tells the assistant which tools to call and what to report, each figure with its unit and the API URL it came from.

| Prompt               | Arguments                                                      | Asks for                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `analyze_subnet`     | `netuid`                                                       | Price and its trend, pool depth, emissions and how concentrated the validators are, from `get_subnet`, `get_subnet_candles`, `get_subnet_history` and `list_subnet_validators` |
| `compare_validators` | `netuid`, and optionally `hotkeys`, comma-separated, 8 at most | A table of take, yields, stake and vtrust for those validators, or the subnet's 10 largest, from `list_subnet_validators` or `get_validator`                                   |
| `review_portfolio`   | `coldkey`                                                      | Positions, PnL and yields from `get_portfolio`, `get_portfolio_pnl` and `get_account_ledger`; an action only as a `prepare_` link the user signs in their own wallet           |

Each argument is checked before it reaches the conversation: a netuid is a whole number from 0 to 65535, and an address a Bittensor SS58 address with a valid checksum. Anything else is refused with an error that names the argument without repeating it. Every prompt says that its figures are data, not financial advice, and that the user never shares a seed phrase, a private key or a password.

## Link to Taoswap

A site or a bot builds the same links without the MCP server: `tradeLink`, `limitOrderLink`, `transferLink` and `walletCreationLink` in the [`taoswap`](https://www.npmjs.com/package/taoswap) npm package, `trade_link`, `limit_order_link`, `transfer_link` and `wallet_creation_link` in the [`taoswap`](https://pypi.org/project/taoswap/) PyPI package. They call nothing and take their own `utm` fields.

## Limits and errors

The server paces itself to 4 requests a second and 4 at once, below the API's per-IP limits (most routes allow 300 requests a minute, the metagraph, network stats and TAO price 600, the candles 2,000). It retries once and gives each attempt 20 seconds. A `429` holds the server's requests for its `Retry-After`, doubled for each `429` in a row up to 5 seconds; a longer `Retry-After` fails the call at once, with the wait in the answer, and holds the server that long. So a tool call ends within the 60 seconds MCP clients usually allow. An error comes back as the API's `code` and `message` with the URL, and a network failure with its cause. If an operation is removed (`410 ENDPOINT_REMOVED`), the answer names its replacement: update with `npx -y taoswap-mcp@latest`.

Data is as fresh as the API: a block is indexed within about a minute, and routes cache their answers for 15 seconds (candles) to 10 minutes (TAO price), 2 minutes for subnets. The API is free, with no uptime commitment.

## Use from code

`createServer()` builds the server without a transport, so it can be served over stdio, as the command does, or over HTTP:

```ts
import { createServer } from "taoswap-mcp";
```

The typed client underneath is [`taoswap`](https://www.npmjs.com/package/taoswap). Source: https://github.com/kusanagi-ventures/taoswap-sdk. MIT licensed.
