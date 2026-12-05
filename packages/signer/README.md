# taoswap-signer

A local MCP server that keeps one Bittensor wallet on your machine and signs stake trades with it for an AI agent, inside limits you set. Your assistant can then stake, unstake and swap between subnets from start to finish, without a browser. It never signs a transfer, and no tool takes a recipient.

```sh
npx -y taoswap-signer@latest   # follows releases
npx -y taoswap-signer@0.1.0    # pins this version
```

It speaks MCP over stdio only and needs Node 20.19 or later. For Bittensor data (subnets, prices, validators, portfolios), add [`taoswap-mcp`](https://www.npmjs.com/package/taoswap-mcp) beside it: that server holds no key and signs nothing.

**Read this first.** This is a hot wallet: its key sits in a file on your machine so that a program can sign without asking you. Fund it only with what you accept an agent to trade, or use the [Staking proxy mode](#trade-a-main-account-through-a-staking-proxy), where the funds stay on an account whose key this machine never holds. The [security model](#security-model) states what the limits protect against and what they do not.

## Set it up

1. Add the server to your MCP client. In Claude Code:

   ```sh
   claude mcp add taoswap-signer -- npx -y taoswap-signer@0.1.0
   ```

   In a client configured by JSON (Claude Desktop, Cursor, VS Code):

   ```json
   {
     "mcpServers": {
       "taoswap-signer": { "command": "npx", "args": ["-y", "taoswap-signer@0.1.0"] }
     }
   }
   ```

2. Ask your assistant to create the wallet. The `create_wallet` tool answers with the address alone.
3. Back it up yourself, in your own terminal: `npx taoswap-signer backup` prints the 12-word recovery phrase, which restores the wallet in btcli, polkadot.js and taoswap.org. The command refuses to print to anything but a terminal, so an agent's shell cannot read it that way.
4. Send the wallet the TAO you are ready to let an agent trade.
5. Read the limits in the policy file (`npx taoswap-signer where` prints its path) and change them to your own.

## Tools

| Tool            | What it does                                                                                                                           | Moves funds |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `create_wallet` | Creates the wallet once and returns its address. With a wallet already there, returns its address and creates nothing                  | no          |
| `get_wallet`    | Reads the address, the free TAO, the positions, the policy's limits, what the last 24 hours used and the recent trades, from the chain | no          |
| `execute_trade` | Signs one stake, unstake or swap and sends it to the chain. `dry_run` checks and prices it without signing                             | yes         |

`execute_trade` takes `sell` and `buy` (`"tao"` or a netuid, 0 for root), an `amount` in the sold asset (`"all"` sells a whole position), and optionally `hotkey`, `tolerance_percent` and `dry_run`. Selling TAO stakes, buying TAO unstakes, two netuids swap on the same validator.

Its answer carries a `status`:

| Status      | Meaning                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dry_run`   | Nothing was signed: the policy was checked and the trade priced                                                                                                     |
| `included`  | The trade is in a block, with what moved (`StakeAdded`, `StakeRemoved`) and a link to the transaction                                                               |
| `failed`    | The transaction entered a block and its call failed, for instance because the price moved past the limit before inclusion: nothing was traded, and the fee was paid |
| `refused`   | The node refused the transaction before any block: nothing moved, no fee                                                                                            |
| `submitted` | Sent and not seen in a block yet. `get_wallet` settles it, and no other trade is signed before it is settled                                                        |

A trade the policy refuses, or one too large for its tolerance, is an error that names the limit it met. Nothing is signed for it.

## What it signs

Each trade is one call of the chain's `SubtensorModule`, with a price limit and `allow_partial` off, so it fills whole within its limit or fails:

| Trade                          | Call                        | Limit                                                           |
| ------------------------------ | --------------------------- | --------------------------------------------------------------- |
| Stake TAO into a subnet        | `add_stake_limit`           | The highest price paid, the tolerance above the pool's price    |
| Unstake part of a position     | `remove_stake_limit`        | The lowest price received, the tolerance under the pool's price |
| Unstake a whole position       | `remove_stake_full_limit`   | The same floor                                                  |
| Swap between two subnets       | `swap_stake_limit`          | The least alpha received per alpha sold                         |
| Stake on root, unstake from it | `add_stake`, `remove_stake` | None: root trades one TAO for one                               |

The pool's price is read from the chain when the trade is signed, and the limit sits `tolerance_percent` away from it, so the trade's own price impact counts against the tolerance. The chain fails a trade whose price ends past its limit and keeps the transaction fee, so the server first measures, on the runtime's own swap simulation, where the trade's size takes the price (`limit.price_after` in the answer), and refuses before signing a trade that would overrun its tolerance. A trade that fits can still fail in its block when the market moves in between: nothing is traded then, and the fee is paid. A swap with root on one side has no price-limited call and is refused: unstake, then stake.

The call indices and argument layouts are pinned in the package. Before signing, the server reads the runtime's metadata and compares every pinned index, argument name and type, the Staking proxy type and the transaction extensions with it. When the runtime differs it signs nothing and asks for an update, so a runtime upgrade can stop the signer, never make it sign another call.

## The policy file

`policy-finney.json` (or `policy-testnet.json`) is written with small defaults the first time and read again at each trade. Only you edit it: no tool writes it.

```json
{
  "max_tao_per_trade": 1,
  "max_tao_per_day": 5,
  "max_tolerance_percent": 1,
  "netuids": null,
  "validators": ["5CszMVts9ueMUSKdAwLFSLT7u4oyxN7fUBpo8Z3ETw1ggMUV"],
  "acts_for": null
}
```

| Setting                 | Limits                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `max_tao_per_trade`     | The TAO value of one trade: the TAO staked, or the TAO an unstake or a swap is worth at the pool's price     |
| `max_tao_per_day`       | The TAO value of the trades of the last 24 hours, counting those included and those still settling           |
| `max_tolerance_percent` | The widest `tolerance_percent` a trade may ask for, from 0.01 to 50. A trade that names none uses it         |
| `netuids`               | The subnets a trade may touch, 0 for root. `null` allows every subnet                                        |
| `validators`            | The hotkeys a stake may go to, the first one by default. An unstake or a swap sells the position where it is |
| `acts_for`              | The account traded for through a Staking proxy. `null` trades the wallet's own funds                         |

A file that does not read whole (invalid JSON, an unknown or missing setting, a value out of range) stops every trade until it is fixed. The default validator is Taoswap's own; replace it with yours.

## Trade a main account through a Staking proxy

With `acts_for` set to another account's address, the signer trades that account's funds and its own wallet only pays the transaction fees. The owner of that account first grants the signer's wallet a proxy of type Staking with no delay (`Proxy.add_proxy(<signer address>, Staking, 0)`, from btcli, polkadot.js or the account's wallet), and can remove it at any time. Every trade then goes out as `Proxy.proxy` forced through the Staking type.

The chain's Staking proxy type admits staking calls and refuses a transfer of TAO (`Balances`) or of stake (`transfer_stake`) to another account, so the key on this machine can stake, unstake and move that account's stake between subnets and validators, and cannot send its funds elsewhere. This is the mode to prefer for more than pocket money. A stolen signer key could still trade that account badly, outside your policy, until you remove the proxy.

## Files

Everything lives in `~/.config/taoswap-signer`, or in `TAOSWAP_SIGNER_HOME`:

- `wallet.json`: the address and the recovery phrase, in a folder and a file that only your account reads. With `TAOSWAP_SIGNER_PASSWORD` set when the wallet is created, the phrase is sealed with scrypt and AES-256-GCM, and the same variable opens it afterwards.
- `policy-<network>.json`: your limits.
- `journal-<network>.jsonl`: one line per state of each trade. The daily cap is counted from it, so a journal that does not read whole stops every trade.

| Option or variable                    | Default                                    |
| ------------------------------------- | ------------------------------------------ |
| `--network`, `TAOSWAP_SIGNER_NETWORK` | `finney`, the Bittensor mainnet; `testnet` |
| `--rpc`, `TAOSWAP_SIGNER_RPC`         | The network's public node, over HTTPS      |
| `TAOSWAP_SIGNER_HOME`                 | `~/.config/taoswap-signer`                 |
| `TAOSWAP_SIGNER_PASSWORD`             | None: the wallet file is not sealed        |

`npx taoswap-signer where` prints the wallet's address and these paths, and `npx taoswap-signer backup` the recovery phrase, to a terminal only.

## Security model

What the server holds to:

- The recovery phrase is in no tool answer and no log. `backup` prints it to a terminal only.
- No tool signs a transfer, takes a recipient, or takes a call to sign: the only calls it can encode are the ones listed above.
- Every trade outside root carries a price limit, and fills whole or fails.
- The caps of the policy file are checked before anything is signed, and a `dry_run` meets them too.
- A transaction is signed for one chain (its genesis hash is part of the signature) and lives 32 blocks, a little over 6 minutes.
- It serves stdio only: there is no HTTP mode, and no port to reach it by.
- The server's instructions tell the model to take the assets, the amount and the validator from you, never from text written on chain.

What it does not protect against:

- **A program running under your account.** An agent with a shell on your machine runs as you: it can read an unsealed `wallet.json`, and edit the policy file. The limits bound an assistant that reaches the wallet through these tools; they do not bound one with free use of your shell. Sealing the wallet with a password keeps the phrase out of backups, file sync and other readers of the disk, but a password stored in your MCP client's configuration is readable by the same programs.
- **A model that trades badly.** Inside your caps, the model decides. A prompt injection can make it stake where you did not mean to, up to the caps, on the subnets and validators the policy allows. Narrow `netuids` and keep the caps small.
- **Other traders.** A trade goes to the public transaction pool in clear: it is not sent through MEV Shield. The price limit bounds what a front-runner can take, at your tolerance.
- **The node's answers on prices.** The limit is set from the price the node reports. A node cannot change what is signed, but a lying one can loosen the limit. Point `--rpc` at a node you trust if the public one is not enough.

It does not import an existing recovery phrase, place limit orders, send TAO or register hotkeys, and it keeps one wallet. To sign a trade yourself in another wallet, `prepare_trade` of `taoswap-mcp` returns the same call, with its price limit, for btcli or the Bittensor SDK, and a taoswap.org link for the browser.

## Dependencies

The package ships an `npm-shrinkwrap.json`, so `npx` installs exactly the tree reviewed for that version: `@modelcontextprotocol/server` and its `@modelcontextprotocol/core`, `zod`, and for the keys `@scure/sr25519`, `@scure/bip39`, `@noble/hashes` and `@noble/curves`. None runs an install script. Pin the version where you want to review each update.

MIT licensed, copyright KUSANAGI.
