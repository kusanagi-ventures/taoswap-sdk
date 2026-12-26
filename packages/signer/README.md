# taoswap-signer

A local MCP server that keeps one Bittensor wallet on your machine and signs stake trades with it for an AI agent, inside limits you set. Your assistant can then stake, unstake and swap between subnets from start to finish, without a browser. It never signs a transfer, and no tool takes a recipient.

```sh
npx -y taoswap-signer@0.1.3    # pins this version, to review each update
npx -y taoswap-signer@latest   # follows releases
```

It speaks MCP over stdio only and needs Node 20.19 or later. For Bittensor data (subnets, prices, validators, portfolios), add [`taoswap-mcp`](https://www.npmjs.com/package/taoswap-mcp) beside it: that server holds no key and signs nothing.

**Read this first.** This is a hot wallet: its key sits in a file on your machine so that a program can sign without asking you. Fund it only with what you accept an agent to trade, and read the [security model](#security-model), which states what the limits protect against and what they do not.

## Set it up

1. Add the server to your MCP client. In Claude Code:

   ```sh
   claude mcp add taoswap-signer -- npx -y taoswap-signer@0.1.3
   ```

   In Claude Desktop or Cursor:

   ```json
   {
     "mcpServers": {
       "taoswap-signer": { "command": "npx", "args": ["-y", "taoswap-signer@0.1.3"] }
     }
   }
   ```

   In VS Code (`mcp.json`):

   ```json
   {
     "servers": {
       "taoswap-signer": { "type": "stdio", "command": "npx", "args": ["-y", "taoswap-signer@0.1.3"] }
     }
   }
   ```

2. Ask your assistant to create the wallet. The `create_wallet` tool writes the wallet and a policy file with small default limits, and answers with the address alone.
3. Back it up yourself, in your own terminal: `npx -y taoswap-signer@0.1.3 backup` prints the 24-word recovery phrase, which restores the wallet in btcli, polkadot.js and taoswap.org. Run it yourself, and never ask the assistant to.
4. Send the wallet the TAO you are ready to let an agent trade.
5. Read the limits in the policy file (`npx -y taoswap-signer@0.1.3 where` prints its path) and change them to your own.

These commands read the same `TAOSWAP_SIGNER_HOME`, `TAOSWAP_SIGNER_PASSWORD` and `--network` as the server. Where you set them in your client's configuration alone, your terminal lacks them, and `where` answers that there is no wallet yet.

## Tools

| Tool            | What it does                                                                                                                                 | Moves funds |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `create_wallet` | Creates the wallet once, with its policy file, and returns its address. With a wallet already there, returns its address and creates nothing | no          |
| `get_wallet`    | Reads the address, the free TAO, the positions, the policy's limits, what the last 24 hours used and the recent trades, from the chain       | no          |
| `execute_trade` | Signs one stake, unstake or swap and sends it to the chain. `dry_run` checks and prices it without signing                                   | yes         |

`execute_trade` takes `sell` and `buy` (`"tao"` or a netuid, 0 for root), an `amount` in the sold asset (`"all"` sells a whole position), and optionally `hotkey`, `tolerance_percent` and `dry_run`. Selling TAO stakes, buying TAO unstakes, two netuids swap. A swap leaves the stake with the same validator on the subnet bought: swap into a subnet that validator serves, since stake with a validator a subnet does not list earns nothing there.

Its answer carries a `status`:

| Status      | Meaning                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dry_run`   | Nothing was signed: the policy was checked and the trade priced                                                                                                                                   |
| `included`  | The trade is in a block, with what moved (`StakeAdded`, `StakeRemoved`) and a link to the transaction                                                                                             |
| `failed`    | The transaction entered a block and its call failed, for instance because the price moved past the limit before inclusion: nothing was traded, and the fee was paid                               |
| `refused`   | The node refused the transaction before any block: nothing moved, no fee                                                                                                                          |
| `submitted` | Sent and not seen in a block yet; `error` holds what the node answered when it did not confirm it. `get_wallet` settles it, and no other trade is signed before it is settled                     |
| `expired`   | In the recent trades of `get_wallet`: the trade never entered a block within its lifetime, or its node had not reached the block it was signed at an hour later, and what became of it is unknown |

Whatever became of it, a trade that was sent counts in the day's cap for 24 hours: that it did not land is the node's word alone.

A trade is signed within a minute of the call or not at all, the wait behind another trade included, and a call the client cancels before the signature signs nothing. When a call ends without an answer, such as at a client's own timeout, let that minute pass and read `get_wallet` before asking for the same trade again: its recent trades show whether it was sent.

A trade the policy refuses, one too large for its tolerance, one under the chain's minimum of 0.002 TAO, a stake of the wallet's own TAO that leaves it less than 0.002 TAO for the transaction fee, or one whose price impact the node cannot simulate, is an error that names what it met. Nothing is signed for it. The minimum does not hold the sale of a whole position (`"all"`).

The chain's `StakeRemoved` counts the alpha net of the pool's fee, so an unstake reads a little under the alpha it sold: nothing stays behind.

`get_wallet` settles a trade left `submitted` by reading the events of its block. A node that no longer keeps the state of that block cannot serve them: the trade then shows as `included` with a note that its outcome was not read, and counts against the daily cap. A node that keeps every block's state, given with `--rpc`, reads them at any time.

## What it signs

Each trade is one call of the chain's `SubtensorModule`, with a price limit and `allow_partial` off, so it fills whole within its limit or fails:

| Trade                          | Call                        | Limit                                                           |
| ------------------------------ | --------------------------- | --------------------------------------------------------------- |
| Stake TAO into a subnet        | `add_stake_limit`           | The highest price paid, the tolerance above the pool's price    |
| Unstake part of a position     | `remove_stake_limit`        | The lowest price received, the tolerance under the pool's price |
| Unstake a whole position       | `remove_stake_full_limit`   | The same floor                                                  |
| Swap between two subnets       | `swap_stake_limit`          | The least alpha received per alpha sold, the pool's fee aside   |
| Stake on root, unstake from it | `add_stake`, `remove_stake` | None: root trades one TAO for one                               |

A swap pays the fee of the pool it leaves, and none on the pool it enters. A partial unstake that leaves under 0.02 TAO with a validator you do not own makes the chain sell what is left too.

The pool's price is read from the chain when the trade is signed, and the limit sits `tolerance_percent` away from it, rounded toward the price so that a limit in whole rao is never wider than asked. The trade's own price impact counts against the tolerance. The chain fails a trade whose price ends past its limit and keeps the transaction fee, so the server first measures, on the runtime's own swap simulation, where the trade's size takes the price (`limit.price_after` in the answer), and refuses before signing a trade that would overrun its tolerance, or one the node cannot simulate. A trade that fits can still fail in its block when the market moves in between: nothing is traded then, and the fee is paid. A swap with root on one side is refused by choice, though the chain takes a price limit there: unstake, then stake, as two trades, which costs a second transaction fee, leaves the amount in free TAO in between and counts it twice against `max_tao_per_day`.

The call indices and argument layouts are pinned in the package, with the runtime's transaction version, which is part of every signature. Before signing, the server reads the runtime's version, the hash of its code and its metadata at one block, and compares every pinned index, argument name and type, the Staking proxy type and the transaction extensions, in their order, with that metadata. It then reads each call's own bytes back through the metadata, and signs only when they decode as the trade and nothing else. When the runtime differs it signs nothing and asks for an update: a runtime upgrade stops the signer, and funds stay where they are until a release supports the new runtime.

## The policy file

`policy-finney.json` (or `policy-testnet.json`) is written with small defaults when the wallet is created, and read again at each trade. Only you edit it: no tool writes it.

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

| Setting                 | Limits                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `max_tao_per_trade`     | The TAO value of one trade: the TAO staked, or the TAO an unstake or a swap is worth at the pool's price                                    |
| `max_tao_per_day`       | The TAO value of the trades sent in the last 24 hours, whatever became of them: that one was refused, failed or expired is the node's word  |
| `max_tolerance_percent` | The widest `tolerance_percent` a trade may ask for, from 0.01 to 50, held in whole hundredths of a percent. A trade that names none uses it |
| `netuids`               | The subnets a trade may touch, on either side, 0 for root. `null` allows every subnet                                                       |
| `validators`            | The hotkeys a stake may go to, the first one by default. An unstake or a swap sells the position where it is                                |
| `acts_for`              | The account traded for through a Staking proxy. `null` trades the wallet's own funds                                                        |

A file that is missing, or that does not read whole (invalid JSON, an unknown or missing setting, a value out of range), stops every trade, and `get_wallet`, until it is there and fixed. Deleting the file is therefore a way to stop the signer. `npx -y taoswap-signer@0.1.3 policy` writes it again with the defaults, and never replaces one that exists. The default validator is Taoswap's own; replace it with yours.

## Trade a main account through a Staking proxy

With `acts_for` set to another account's address, the signer trades that account's funds and its own wallet only pays the transaction fees. The owner of that account first grants the signer's wallet a proxy of type Staking with no delay (`Proxy.add_proxy(<signer address>, Staking, 0)`, from btcli, polkadot.js or the account's wallet), and ends it with `Proxy.remove_proxy(<signer address>, Staking, 0)`. The chain reserves a deposit on that account while the proxy stands, and returns it when the proxy is removed. Every trade then goes out as `Proxy.proxy` forced through the Staking type.

The chain's Staking proxy type admits staking calls and refuses a transfer of TAO (`Balances`) or of stake (`transfer_stake`) to another account, so the key on this machine never holds that account's funds and cannot send them away. It can still lose them. Whoever steals the signer's key can sign any staking call for that account, outside your policy and without a price limit: stake its TAO into a thin subnet whose alpha they hold, and sell into the price they raised. Grant the proxy for the time you use it, on an account that holds what you accept to expose, and remove it at once if this machine may be compromised.

## Take funds out, stop it, retire it

- The signer never transfers. To take funds out, unstake through your assistant, then restore the recovery phrase in btcli, polkadot.js or taoswap.org and send the free TAO from there.
- To stop trading at once, delete the policy file, or set `max_tao_per_day` to 0. The file is read once more right before each signature, so this stops a trade being prepared too, as cancelling the request in your client does.
- To retire the wallet, take its funds out, remove the server from your MCP client, then delete the folder that `where` prints.
- After a runtime upgrade that moves a pinned call, every trade answers that the runtime differs. Funds stay where they are, and trading resumes with the release that supports the new runtime: change the version pinned in your client's configuration.

## Files

Everything lives in `~/.config/taoswap-signer`, or in `TAOSWAP_SIGNER_HOME`, an absolute path:

- `wallet.json`: the address and the recovery phrase, in a file that only your account reads. With `TAOSWAP_SIGNER_PASSWORD` set when the wallet is created, the phrase is sealed with scrypt and AES-256-GCM, and the same variable opens it afterwards. Set later, it seals nothing: `where` says which of the two the file holds.
- `policy-<network>.json`: your limits.
- `journal-<network>.jsonl`: one line per state of each trade. The daily cap is counted from it, so a journal that does not read whole stops every trade.

The signer creates the folder for your account alone. It refuses a wallet file that other accounts of the machine can read, and a folder, a policy or a journal that they can write. Two clients can each start the server on the same folder: the journal holds them to one unsettled trade at a time, and to one daily count.

| Option or variable                    | Default                                    |
| ------------------------------------- | ------------------------------------------ |
| `--network`, `TAOSWAP_SIGNER_NETWORK` | `finney`, the Bittensor mainnet; `testnet` |
| `--rpc`, `TAOSWAP_SIGNER_RPC`         | The network's public node, over HTTPS      |
| `TAOSWAP_SIGNER_HOME`                 | `~/.config/taoswap-signer`                 |
| `TAOSWAP_SIGNER_PASSWORD`             | None: the wallet file is not sealed        |

`npx -y taoswap-signer@0.1.3 where` prints the wallet's address, whether its phrase is sealed, its folder and the path of its policy file. `policy` writes a missing policy file with the defaults. `backup` prints the recovery phrase when it runs in a terminal.

## Security model

What the server holds to:

- The recovery phrase is in no tool answer, no error and no log.
- No tool signs a transfer, takes a recipient, or takes a call to sign: the only calls it can encode are the ones listed above, and each is read back through the runtime before it is signed.
- Every trade outside root carries a price limit, and fills whole or fails.
- The caps of the policy file are checked before anything is signed, and a `dry_run` meets them too.
- A transaction is signed for one chain (its genesis hash is part of the signature) and one runtime version, pays no tip, and lives 32 blocks, a little over 6 minutes.
- It serves stdio only: there is no HTTP mode, and no port to reach it by.
- The server's instructions tell the model to take the assets, the amount and the validator from you, never from text written on chain. What a node says reaches the model as a quote, cut short.

What it does not protect against:

- **A program running under your account.** Claude Code, Cursor and VS Code's agent mode give the agent a shell by default, and an agent with a shell on your machine runs as you. It can read an unsealed `wallet.json`, edit the policy file, and run `backup` in a pseudo-terminal, which the command cannot tell from yours: its terminal check only keeps the phrase out of a pipe or a file by accident. The limits bound an assistant that reaches the wallet through these tools. They bind one with a shell only if you deny it the shell, or the signer's folder. Sealing the wallet with a password keeps the phrase out of backups, file sync and other readers of the disk, but a password stored in your MCP client's configuration is readable by the same programs.
- **A model that trades badly.** Inside your caps, the model decides. A prompt injection can make it stake where you did not mean to, up to the caps, on the subnets and validators the policy allows. Narrow `netuids` and keep the caps small.
- **Other traders.** A trade goes to the public transaction pool in clear: it is not sent through MEV Shield. The price limit bounds what a front-runner can take, at your tolerance.
- **A stolen key behind a Staking proxy.** It cannot transfer the main account's funds, and can still trade them away, as [that section](#trade-a-main-account-through-a-staking-proxy) states.
- **The node's answers.** The price the limit is set from, the simulation the size check runs on and the runtime's description the pins are compared with all come from the node. A node cannot change which call is signed or for whom, and the chain refuses a signature made for another runtime version or transaction version than its own. A lying node can still loosen the limit. It can also make a sale look small to the caps, which count it at the price and the position the node reports, and could hide a runtime change that kept both versions. It cannot make the daily cap forget a trade that was sent. Point `--rpc` at a node you trust if the public one is not enough.

It does not import an existing recovery phrase, place limit orders, send TAO or register hotkeys, and it keeps one wallet. To sign a trade yourself in another wallet, `prepare_trade` of `taoswap-mcp` returns the same trade as an unsigned call with a price limit, which the Bittensor SDK or polkadot.js signs, and as a taoswap.org link for the browser.

## Dependencies

The package ships an `npm-shrinkwrap.json`, so `npx` installs exactly the tree reviewed for that version: `@modelcontextprotocol/server` and its `@modelcontextprotocol/core`, `zod`, and for the keys `@scure/sr25519`, `@scure/bip39`, `@noble/hashes` and `@noble/curves`. None runs an install script, which the repository's checks refuse. Pin the version where you want to review each update.

MIT licensed, copyright KUSANAGI.
