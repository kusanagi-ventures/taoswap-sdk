import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { verify } from "@scure/sr25519";
import { Chain, NETWORKS } from "../src/chain.ts";
import { decodeAddress } from "../src/hash.ts";
import { encodeCall, extensionBytes, throughStakingProxy } from "../src/pins.ts";
import { Rpc } from "../src/rpc.ts";
import { concat, fromHex, toHex } from "../src/scale.ts";
import {
  appendJournal,
  createWallet,
  type JournalEntry,
  loadPolicy,
  type Policy,
  policyFile,
  Refused,
  readJournal,
  writeDefaultPolicy,
} from "../src/store.ts";
import { executeTrade, fromRao, settlePending, type TradeDeps, type TradeRequest, toRao } from "../src/trade.ts";
import { blockHash, event, FakeNode, OTHER, SECOND_VALIDATOR, takeApart, tempHome, VALIDATOR } from "./helpers.ts";

const TAO = 1_000_000_000n;
const NOW = new Date("2026-12-05T12:00:00Z");

function setup(policy: Partial<Policy> = {}) {
  const home = tempHome();
  const { address } = createWallet(home, undefined);
  writeDefaultPolicy(home, "finney");
  const node = new FakeNode();
  node.free.set(address, 3n * TAO);
  node.prices.set(64, 68_039_032n);
  node.prices.set(18, 24_000_000n);
  if (Object.keys(policy).length > 0)
    writeFileSync(policyFile(home, "finney"), JSON.stringify({ ...loadPolicy(home, "finney"), ...policy }));
  const deps: TradeDeps = { chain: node.chain(), home, password: undefined, now: () => NOW, sleep: async () => {}, watchMs: 2000 };
  const trade = (request: TradeRequest) => executeTrade(deps, request);
  return { home, address, node, deps, trade };
}

/** The call a submitted transaction carries, its signature checked against the payload the chain would rebuild. */
function signedCall(transaction: string, address: string, nonce = 5): string {
  const { signer, signature, rest } = takeApart(transaction);
  assert.deepEqual(signer, decodeAddress(address), "signed by the wallet");
  const context = {
    specVersion: 602,
    transactionVersion: 3,
    genesisHash: fromHex(NETWORKS.finney.genesisHash),
    birth: { number: 1000, hash: fromHex(blockHash(1000)) },
    nonce,
  };
  const { extra, implicit } = extensionBytes(context);
  assert.equal(toHex(rest.subarray(0, extra.length)), toHex(extra));
  const call = rest.subarray(extra.length);
  assert.ok(verify(concat(call, extra, implicit), signature, signer), "the signature covers the call, the nonce, the era and the chain");
  return toHex(call);
}

/** The node's chain, with something that happens while a trade, its checks passed, reads its nonce. */
function whileReadingTheNonce(node: FakeNode, happens: () => void): Chain {
  const rpc = new Rpc("https://node.test", {
    spacingMs: 0,
    sleep: async () => {},
    fetch: async (url, init) => {
      if ((JSON.parse(init.body) as { method: string }).method === "system_accountNextIndex") happens();
      return node.fetch(url, init);
    },
  });
  return new Chain("finney", rpc);
}

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(caught instanceof Refused, `expected a refusal, got ${String(caught)}`);
  return caught.message;
};

describe("a stake", () => {
  it("goes out as add_stake_limit, its limit the tolerance above the price read from the chain, and comes back with what moved", async () => {
    const { node, address, home, trade } = setup();
    node.include = () => [
      event.record(1, event.stake("StakeAdded", address, VALIDATOR, 499_750_000n, 7_345_048_647n, 64)),
      event.record(1, event.success()),
    ];
    const result = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.equal(result.status, "included");
    assert.deepEqual(result.trade, { kind: "stake", sell: "tao", buy: 64, amount: "0.5", amount_unit: "TAO", hotkey: VALIDATOR });
    assert.deepEqual(result.call, {
      pallet: "SubtensorModule",
      method: "add_stake_limit",
      args: { hotkey: VALIDATOR, netuid: 64, amount_staked: "500000000", limit_price: "68719422", allow_partial: false },
      through_staking_proxy: false,
    });
    assert.deepEqual(result.limit, {
      price: "0.068719422",
      unit: "TAO per alpha",
      tolerance_percent: 1,
      reference_price: "0.068039032",
      price_after: "0.068039028",
    });
    assert.deepEqual(result.expected, { receive: "7.345048647", unit: "alpha of subnet 64" });
    assert.deepEqual(result.moved, [{ event: "StakeAdded", netuid: 64, tao: "0.49975", alpha: "7.345048647" }]);
    assert.deepEqual([result.block, result.url, result.tao_value], [1001, "https://taoswap.org/extrinsics/1001-1", "0.5"]);
    assert.equal(node.submitted.length, 1);
    assert.equal(
      signedCall(node.submitted[0] ?? "", address),
      toHex(encodeCall({ method: "add_stake_limit", hotkey: decodeAddress(VALIDATOR), netuid: 64, amount: TAO / 2n, limit: 68_719_422n })),
    );
    const [entry] = readJournal(home, "finney");
    assert.deepEqual(
      [entry?.status, entry?.hash, entry?.tao_value, entry?.block, entry?.method],
      ["included", result.hash, "500000000", 1001, "add_stake_limit"],
    );
    assert.deepEqual(entry?.moved, [{ name: "StakeAdded", netuid: 64, tao: "499750000", alpha: "7345048647" }]);
  });

  it("takes a tolerance under the policy's, a validator of the policy, and root one for one without a limit", async () => {
    const { node, address, trade } = setup({ validators: [VALIDATOR, SECOND_VALIDATOR] });
    const tight = await trade({ sell: "tao", buy: 64, amount: "0.1", tolerancePercent: 0.25, hotkey: SECOND_VALIDATOR });
    assert.equal(tight.call.args.limit_price, "68209129", "68039032 x 1.0025 = 68209129.58, rounded toward the price");
    assert.equal(tight.call.args.hotkey, SECOND_VALIDATOR);
    const root = await trade({ sell: "tao", buy: 0, amount: "0.2" });
    assert.deepEqual(
      [root.call.method, root.limit, root.expected],
      ["add_stake", undefined, { receive: "0.2", unit: "TAO staked on root" }],
    );
    assert.equal(
      signedCall(node.submitted[1] ?? "", address),
      toHex(encodeCall({ method: "add_stake", hotkey: decodeAddress(VALIDATOR), netuid: 0, amount: TAO / 5n })),
    );
  });

  it("signs nothing on a dry run", async () => {
    const { node, home, trade } = setup();
    const result = await trade({ sell: "tao", buy: 64, amount: "0.5", dryRun: true });
    assert.equal(result.status, "dry_run");
    assert.equal(result.call.method, "add_stake_limit");
    assert.equal(result.hash, undefined);
    assert.match(result.note, /^Nothing was signed/);
    assert.equal(node.count("author_submitExtrinsic"), 0);
    assert.deepEqual(readJournal(home, "finney"), []);
  });
});

describe("the policy", () => {
  it("refuses a trade above its caps, outside its subnets, to another validator or at a wider tolerance, before anything is signed", async () => {
    const { node, home, trade } = setup({ netuids: [0, 64], max_tao_per_day: 1.2 });
    const file = policyFile(home, "finney");
    assert.equal(
      await refusal(trade({ sell: "tao", buy: 64, amount: "1.000000001" })),
      `This trade is worth 1.000000001 TAO, above the policy's max_tao_per_trade of 1. Only the user raises it, in ${file}.`,
    );
    assert.match(
      await refusal(trade({ sell: "tao", buy: 18, amount: "0.1" })),
      /^The policy does not allow subnet 18: its netuids are 0, 64\.$/,
    );
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.1", hotkey: OTHER })),
      /^The policy does not allow staking to 5Grw.*its validators are/,
    );
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.1", tolerancePercent: 5 })),
      /^tolerance_percent must be from 0\.01 to 1, the policy's max_tolerance_percent\.$/,
    );
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "4", dryRun: true })),
      /above the policy's max_tao_per_trade/,
      "a dry run meets the caps too",
    );
    assert.equal(node.count("author_submitExtrinsic"), 0);

    assert.equal((await trade({ sell: "tao", buy: 64, amount: "0.7" })).status, "included");
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.6" })),
      /worth 0\.6 TAO and the last 24 hours already hold 0\.7, above the policy's max_tao_per_day of 1\.2/,
    );
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "0.5" })).status, "included", "what still fits the day goes through");
    assert.equal(node.count("author_submitExtrinsic"), 2);
  });

  it("stops every trade at a cap of 0 or under one rao, a trade worth nothing by the node's word included", async () => {
    for (const [cap, set] of [
      ["max_tao_per_trade", 0],
      ["max_tao_per_day", 0],
      ["max_tao_per_trade", 9e-10],
      ["max_tao_per_day", 9e-10],
    ] as const) {
      const { node, address, trade } = setup({ [cap]: set });
      node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 0, stake: 0n }]);
      for (const request of [
        { sell: "tao", buy: 64, amount: "0.5" },
        { sell: 64, buy: "tao", amount: "all" },
      ] as const)
        assert.match(await refusal(trade(request)), new RegExp(`^The policy's ${cap} is ${set}, so no trade is signed`));
      assert.deepEqual(node.calls, []);
    }
  });

  it("is read at each trade, and a file that does not read whole stops everything", async () => {
    const { home, trade } = setup();
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "2", dryRun: true })), /max_tao_per_trade of 1/);
    writeFileSync(policyFile(home, "finney"), JSON.stringify({ ...loadPolicy(home, "finney"), max_tao_per_trade: 2 }));
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "2", dryRun: true })).status, "dry_run");
    writeFileSync(policyFile(home, "finney"), "{");
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "0.1" })), /is not valid JSON\. Nothing is signed/);
  });

  it("is read again right before the signature, so that a stop during the reads stops the trade", async () => {
    for (const [change, reason] of [
      [(path: string) => rmSync(path), /policy/],
      [
        (path: string) => writeFileSync(path, readFileSync(path, "utf8").replace(/"max_tao_per_day": \d+/, '"max_tao_per_day": 0')),
        /^The policy file changed while this trade was being checked: nothing was signed\./,
      ],
    ] as const) {
      const { node, home, deps } = setup();
      const chain = whileReadingTheNonce(node, () => change(policyFile(home, "finney")));
      assert.match(await refusal(executeTrade({ ...deps, chain }, { sell: "tao", buy: 64, amount: "0.5" })), reason);
      assert.equal(node.submitted.length, 0);
      assert.deepEqual(readJournal(home, "finney"), []);
    }
  });

  it("signs nothing once the client cancelled its request", async () => {
    const { node, home, deps } = setup();
    const cancelled = new AbortController();
    const chain = whileReadingTheNonce(node, () => cancelled.abort());
    const asked = executeTrade({ ...deps, chain }, { sell: "tao", buy: 64, amount: "0.5", signal: cancelled.signal });
    assert.equal(await refusal(asked), "The request was cancelled before the signature: nothing was signed.");
    assert.equal(node.submitted.length, 0);
    assert.deepEqual(readJournal(home, "finney"), []);
  });

  it("signs up to a minute after it was asked, and nothing later", async () => {
    for (const seconds of [60, 61]) {
      const { node, home, deps } = setup();
      let time = NOW.getTime();
      const chain = whileReadingTheNonce(node, () => {
        time += seconds * 1000;
      });
      const asked = executeTrade({ ...deps, chain, now: () => new Date(time) }, { sell: "tao", buy: 64, amount: "0.5" });
      if (seconds === 60) assert.equal((await asked).status, "included");
      else {
        assert.match(
          await refusal(asked),
          /^The checks ended over a minute after this trade was asked, too late to sign it: nothing was signed\./,
        );
        assert.equal(node.submitted.length, 0);
        assert.deepEqual(readJournal(home, "finney"), []);
      }
    }
  });

  it("counts that minute from the request, the wait behind another trade included", async () => {
    const { node, deps } = setup();
    let time = NOW.getTime();
    const chain = whileReadingTheNonce(node, () => {
      time += 40_000;
    });
    const both = { ...deps, chain, now: () => new Date(time) };
    const first = executeTrade(both, { sell: "tao", buy: 64, amount: "0.5" });
    const second = executeTrade(both, { sell: "tao", buy: 64, amount: "0.4" });
    assert.equal((await first).status, "included");
    assert.match(await refusal(second), /over a minute after this trade was asked/);
    assert.equal(node.submitted.length, 1);
  });

  it("refuses a stake the account cannot fund, a wallet that cannot pay the fee, and a request that names no trade", async () => {
    const { node, address, trade } = setup({ max_tao_per_trade: 100, max_tao_per_day: 100 });
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "3.5" })),
      new RegExp(`^${address} holds 3 free TAO, less than the 3\\.5 to stake\\.$`),
    );
    for (const amount of ["0", "-1", "1e3", "1.0000000001", "abc", ""])
      assert.match(await refusal(trade({ sell: "tao", buy: 64, amount })), /amount must be/, amount);
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "all" })), /a stake names its amount of TAO/);
    assert.match(await refusal(trade({ sell: 64, buy: 64, amount: "1" })), /two different assets/);
    assert.match(await refusal(trade({ sell: "tao", buy: 70000, amount: "1" })), /buy must be "tao" or a netuid/);
    node.prices.set(7, 0n);
    assert.match(
      await refusal(trade({ sell: "tao", buy: 7, amount: "1" })),
      /Subnet 7 has no pool price, so no limit can bound the trade\./,
    );
    assert.equal(node.count("author_submitExtrinsic"), 0);
  });

  it("holds a sale and a swap to its subnets on both sides, and counts them at the pool's price", async () => {
    const { node, address, trade } = setup({ netuids: [64, 3], max_tao_per_trade: 0.5 });
    node.prices.set(3, 24_000_000n);
    node.positions.set(address, [
      { hotkey: VALIDATOR, netuid: 18, stake: 5n * TAO },
      { hotkey: VALIDATOR, netuid: 64, stake: 50n * TAO },
      { hotkey: VALIDATOR, netuid: 3, stake: 50n * TAO },
    ]);
    for (const [sell, buy] of [
      [18, "tao"],
      [18, 64],
      [64, 18],
    ] as const)
      assert.match(await refusal(trade({ sell, buy, amount: "1" })), /^The policy does not allow subnet 18: its netuids are 64, 3\.$/);
    assert.match(
      await refusal(trade({ sell: 64, buy: "tao", amount: "10" })),
      /^This trade is worth 0\.68039032 TAO, above the policy's max_tao_per_trade of 0\.5\./,
      "10 alpha at 0.068039032, the fee and the price impact not taken off",
    );
    assert.match(
      await refusal(trade({ sell: 3, buy: 64, amount: "25" })),
      /^This trade is worth 0\.6 TAO, above the policy's max_tao_per_trade/,
    );
    assert.equal(node.count("author_submitExtrinsic"), 0);
  });

  it("rounds a limit and a tolerance toward the price, and refuses a limit that leaves the tolerance no room", async () => {
    const { node, address, trade } = setup({ max_tolerance_percent: 0.015 });
    const fine = await trade({ sell: "tao", buy: 64, amount: "0.1", dryRun: true });
    assert.deepEqual(
      [fine.limit?.tolerance_percent, fine.limit?.price],
      [0.01, "0.068045835"],
      "0.015% is held as 0.01%, and 68039032 x 1.0001 = 68045835.9 rounds down",
    );
    node.prices.set(7, 1000n);
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 7, stake: 5n * TAO }]);
    const noRoom = /^At a price this small, a limit in whole rao leaves no room for this tolerance: nothing is signed\./;
    assert.match(await refusal(trade({ sell: "tao", buy: 7, amount: "0.1", dryRun: true })), noRoom);
    assert.match(await refusal(trade({ sell: 7, buy: "tao", amount: "1", dryRun: true })), noRoom);
  });
});

describe("an unstake and a swap", () => {
  it("sell the position named, or the only one, with a floor the tolerance under the price", async () => {
    const { node, address, trade } = setup({ max_tao_per_trade: 10, max_tao_per_day: 10 });
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 64, stake: 40n * TAO }]);
    node.include = () => [
      event.record(1, event.stake("StakeRemoved", address, VALIDATOR, 679_710_000n, 10n * TAO, 64)),
      event.record(1, event.success()),
    ];
    const part = await trade({ sell: 64, buy: "tao", amount: "10" });
    assert.deepEqual(
      [part.status, part.call.method, part.call.args.amount_unstaked, part.call.args.limit_price, part.tao_value],
      ["included", "remove_stake_limit", "10000000000", "67358642", "0.68039032"],
    );
    assert.equal(part.call.args.limit_price, "67358642", "68039032 x 0.99 = 67358641.68, rounded toward the price");
    assert.deepEqual(part.expected, { receive: "0.680050124", unit: "TAO" });
    assert.equal(part.trade.hotkey, VALIDATOR);
    const whole = await trade({ sell: 64, buy: "tao", amount: "all", tolerancePercent: 0.5 });
    assert.deepEqual(
      [whole.call.method, whole.call.args, whole.trade.amount],
      ["remove_stake_full_limit", { hotkey: VALIDATOR, netuid: 64, limit_price: "67698837" }, "40"],
    );
    assert.equal(
      signedCall(node.submitted[1] ?? "", address),
      toHex(encodeCall({ method: "remove_stake_full_limit", hotkey: decodeAddress(VALIDATOR), netuid: 64, limit: 67_698_837n })),
    );
  });

  it("refuse a position the account does not hold, more than it holds, and a choice it did not make", async () => {
    const { node, address, trade } = setup({ max_tao_per_trade: 10, max_tao_per_day: 1 });
    assert.equal(await refusal(trade({ sell: 64, buy: "tao", amount: "1" })), `${address} holds no position on subnet 64.`);
    node.positions.set(address, [
      { hotkey: VALIDATOR, netuid: 64, stake: 5n * TAO },
      { hotkey: SECOND_VALIDATOR, netuid: 64, stake: 9n * TAO },
    ]);
    assert.match(
      await refusal(trade({ sell: 64, buy: "tao", amount: "1" })),
      /holds 2 positions on subnet 64: name the hotkey of the one to sell/,
    );
    assert.match(await refusal(trade({ sell: 64, buy: "tao", amount: "1", hotkey: OTHER })), /holds no position with 5Grw\S+ on subnet 64/);
    assert.match(await refusal(trade({ sell: 64, buy: "tao", amount: "6", hotkey: VALIDATOR })), /holds 5, less than the 6 to sell\.$/);
    assert.equal((await trade({ sell: 64, buy: "tao", amount: "6", hotkey: SECOND_VALIDATOR })).status, "included");
    assert.match(
      await refusal(trade({ sell: 64, buy: "tao", amount: "all", hotkey: SECOND_VALIDATOR, dryRun: true })),
      /worth 0\.612\d+ TAO and the last 24 hours/,
      "an unstake counts for the TAO it brings",
    );
  });

  it("swap between two subnets on the same validator, bounded by the least alpha received per alpha sold", async () => {
    const { node, address, trade } = setup({ max_tao_per_trade: 10, max_tao_per_day: 20 });
    node.positions.set(address, [{ hotkey: SECOND_VALIDATOR, netuid: 18, stake: 100n * TAO }]);
    const swap = await trade({ sell: 18, buy: 64, amount: "50" });
    // 0.024 / 0.068039032 = 0.352738704 alpha of 64 per alpha of 18, less 1%.
    assert.deepEqual(swap.call.args, {
      hotkey: SECOND_VALIDATOR,
      origin_netuid: 18,
      destination_netuid: 64,
      alpha_amount: "50000000000",
      limit_price: "349211317",
      allow_partial: false,
    });
    assert.deepEqual(swap.limit, {
      price: "0.349211317",
      unit: "alpha of subnet 64 per alpha of subnet 18",
      tolerance_percent: 1,
      reference_price: "0.352738704",
      price_after: "0.352738694",
    });
    assert.equal(swap.tao_value, "1.2", "50 alpha at the pool's price of 0.024, the fee not taken off");
    assert.equal(swap.trade.kind, "swap");
    // 50 alpha less the 0.05% fee of the pool they leave sell for 1.1994 TAO, which buy alpha of 64 whole.
    assert.equal(swap.expected?.receive, "17.628116755", "the chain charges no fee on the pool a swap enters");
    assert.equal(
      signedCall(node.submitted[0] ?? "", address),
      toHex(
        encodeCall({
          method: "swap_stake_limit",
          hotkey: decodeAddress(SECOND_VALIDATOR),
          origin: 18,
          destination: 64,
          amount: 50n * TAO,
          limit: 349_211_317n,
        }),
      ),
    );
    const twoTrades =
      "This signer makes a swap with root on one side as two trades by choice, though the chain takes a price limit there: unstake to free TAO, then stake. That costs a second transaction fee, leaves the amount in free TAO in between and counts it twice against max_tao_per_day.";
    assert.equal(await refusal(trade({ sell: 18, buy: 0, amount: "1" })), twoTrades);
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 0, stake: 5n * TAO }]);
    assert.equal(await refusal(trade({ sell: 0, buy: 64, amount: "1" })), twoTrades);
    const root = await trade({ sell: 0, buy: "tao", amount: "all" });
    assert.deepEqual([root.call.method, root.call.args.amount_unstaked, root.limit], ["remove_stake", "5000000000", undefined]);
  });
});

describe("a trade too small for the chain", () => {
  const tooSmall =
    /^The chain takes no (stake|swap|unstake of part of a position) worth under 0\.002 TAO, the pool's fee taken off, and keeps the transaction fee of one it fails: nothing was signed\. Raise the amount(, or sell it whole with "all")?\.$/;

  it("is refused before it is signed, by the minimum the runtime states", async () => {
    const { node, address, trade } = setup();
    node.positions.set(address, [
      { hotkey: VALIDATOR, netuid: 64, stake: 5n * TAO },
      { hotkey: VALIDATOR, netuid: 0, stake: TAO },
    ]);
    for (const request of [
      { sell: "tao", buy: 64, amount: "0.001" },
      { sell: "tao", buy: 64, amount: "0.002" },
      { sell: "tao", buy: 0, amount: "0.001999999" },
      { sell: 64, buy: "tao", amount: "0.02" },
      { sell: 64, buy: 18, amount: "0.02" },
      { sell: 0, buy: "tao", amount: "0.001" },
    ] as const)
      assert.match(await refusal(trade({ ...request, dryRun: true })), tooSmall, JSON.stringify(request));
    assert.equal(
      (await trade({ sell: "tao", buy: 64, amount: "0.0021", dryRun: true })).status,
      "dry_run",
      "0.002 TAO once the fee is off",
    );
    assert.equal((await trade({ sell: "tao", buy: 0, amount: "0.002", dryRun: true })).status, "dry_run");
  });

  it("still sells a whole position, which the chain takes at any size, and swaps none", async () => {
    const { node, address, trade } = setup();
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 64, stake: TAO / 50n }]);
    assert.equal((await trade({ sell: 64, buy: "tao", amount: "all", dryRun: true })).status, "dry_run");
    // Named, the same amount leaves what the position earns until the block: a sale in part, which the minimum holds.
    assert.match(await refusal(trade({ sell: 64, buy: "tao", amount: "0.02", dryRun: true })), /or sell it whole with "all"\.$/);
    // Root stake earns nothing until a claim: named or not, the whole of it is the same call.
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 0, stake: 1_500_000n }]);
    for (const amount of ["all", "0.0015"]) assert.equal((await trade({ sell: 0, buy: "tao", amount, dryRun: true })).status, "dry_run");
    assert.match(await refusal(trade({ sell: 0, buy: "tao", amount: "0.0014", dryRun: true })), tooSmall);
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 64, stake: TAO / 50n }]);
    assert.match(await refusal(trade({ sell: 64, buy: 18, amount: "all", dryRun: true })), tooSmall);
  });

  it("is refused when it is simulated to nothing, which the caps would count as nothing", async () => {
    const { node, address, trade } = setup();
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 64, stake: 1n }]);
    assert.match(await refusal(trade({ sell: 64, buy: "tao", amount: "all" })), /^The node could not simulate this trade/);
    assert.equal(node.count("author_submitExtrinsic"), 0);
  });

  it("refuses a stake that leaves the wallet nothing to pay its fee with, which the chain would fail and charge", async () => {
    const { node, address, home, trade } = setup({ max_tao_per_trade: 100, max_tao_per_day: 100 });
    assert.equal(
      await refusal(trade({ sell: "tao", buy: 64, amount: "3" })),
      `${address} holds 3 free TAO and pays the transaction fee from it: leave 0.002 of it for the fee.`,
    );
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "2.998" })).status, "included");
    // Behind a proxy the signer's wallet pays, and the account can stake all it holds.
    writeFileSync(policyFile(home, "finney"), JSON.stringify({ ...loadPolicy(home, "finney"), acts_for: OTHER }));
    node.free.set(OTHER, 2n * TAO);
    node.proxies.set(OTHER, [{ delegate: address, type: 8, delay: 0 }]);
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "2" })).status, "included");
  });
});

describe("a trade too large for its pool", () => {
  const tooLarge = (percent: string, tolerance: string) =>
    new RegExp(
      `^At this size the trade itself moves the price by about ${percent}%, past its ${tolerance}% tolerance: the chain would fail it and keep the fee, so nothing was signed\\. Lower the amount, or raise tolerance_percent, which the policy allows up to 1\\.$`,
    );

  it("is refused before it is signed, on a dry run too, since the chain would fail it and keep the fee", async () => {
    const { node, trade } = setup();
    node.reserves.set(64, 200n * TAO);
    // 1 TAO into a pool of 200 ends 1.002% above the price, past a ceiling 1% above it.
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "1" })), tooLarge("1\\.00\\d", "1"));
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "1", dryRun: true })), tooLarge("1\\.00\\d", "1"));
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "0.5", tolerancePercent: 0.25 })), tooLarge("0\\.5\\d*", "0\\.25"));
    assert.equal(node.count("author_submitExtrinsic"), 0);
    const fits = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.equal(fits.status, "included");
    assert.match(fits.limit?.price_after ?? "", /^0\.06837\d+$/, "half a percent above 0.068039032");
  });

  it("is refused on a sale and on a swap by the same measure, the limit being a floor there", async () => {
    const { node, address, trade } = setup({ max_tao_per_trade: 10, max_tao_per_day: 20 });
    node.reserves.set(64, 200n * TAO);
    node.reserves.set(18, 200n * TAO);
    node.positions.set(address, [
      { hotkey: VALIDATOR, netuid: 64, stake: 100n * TAO },
      { hotkey: VALIDATOR, netuid: 18, stake: 100n * TAO },
    ]);
    assert.match(await refusal(trade({ sell: 64, buy: "tao", amount: "40" })), tooLarge("2\\.6\\d*", "1"));
    assert.match(await refusal(trade({ sell: 64, buy: "tao", amount: "all" })), tooLarge("6\\.\\d+", "1"));
    assert.match(await refusal(trade({ sell: 18, buy: 64, amount: "50" })), tooLarge("2\\.3\\d*", "1"));
    assert.equal(node.count("author_submitExtrinsic"), 0);
    const sale = await trade({ sell: 64, buy: "tao", amount: "10" });
    assert.equal(sale.status, "included");
    assert.match(sale.limit?.price_after ?? "", /^0\.0675\d+$/, "0.68% under 0.068039032");
    const swap = await trade({ sell: 18, buy: 64, amount: "10" });
    assert.equal(swap.status, "included");
    assert.ok(
      Number(swap.limit?.price_after) < Number(swap.limit?.reference_price) && Number(swap.limit?.price_after) > Number(swap.limit?.price),
    );
  });

  it("is measured on one block, so that the market's move between two reads never passes for the trade's", async () => {
    const { node, address, trade } = setup();
    node.pace = 1;
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 64, stake: 5n * TAO }]);
    for (const request of [
      { sell: "tao", buy: 64, amount: "0.5" },
      { sell: 64, buy: "tao", amount: "1" },
      { sell: 64, buy: 18, amount: "1" },
    ] as const) {
      node.calls.length = 0;
      await trade({ ...request, dryRun: true });
      const reads = node.calls.filter(({ params }) => /^(SwapRuntimeApi|StakeInfoRuntimeApi)_/.test(String(params[0])));
      assert.ok(reads.length >= 3);
      const blocks = new Set(reads.map(({ params }) => params[2]));
      assert.equal(blocks.size, 1, JSON.stringify(request));
      assert.ok(!blocks.has(blockHash(node.best)), "the chain has moved since");
    }
  });

  it("is measured again at a newer block when the node does not hold the one it named, and given up after three", async () => {
    const { node, deps } = setup();
    const stake = { sell: "tao", buy: 64, amount: "0.5", dryRun: true } as const;
    for (const behind of [1002, 1003]) node.unknown.add(blockHash(behind));
    const sleep = async () => {
      node.best++;
    };
    assert.equal((await executeTrade({ ...deps, sleep }, stake)).status, "dry_run");
    assert.equal(node.best, 1004);
    node.unknown.add(blockHash(1004));
    node.calls.length = 0;
    await assert.rejects(executeTrade(deps, stake), /^RpcError: node\.test does not hold the newest block it named: nothing is signed/);
    const named = node.calls.filter(({ method, params }) => method === "chain_getBlockHash" && params.length === 0);
    assert.equal(named.length, 3);
  });

  it("is not signed when the node cannot simulate it, since its own price impact is then unknown", async () => {
    const { node, home } = setup();
    const rpc = new Rpc("https://node.test", {
      spacingMs: 0,
      sleep: async () => {},
      fetch: async (url, init) => {
        const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
        if (method === "state_call" && String(params[0]).startsWith("SwapRuntimeApi_sim_"))
          return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: 4003, message: "Client error" } }));
        return node.fetch(url, init);
      },
    });
    const deps: TradeDeps = { chain: new Chain("finney", rpc), home, password: undefined, sleep: async () => {}, watchMs: 2000 };
    const unmeasured = /^The node could not simulate this trade, so where its size takes the price is unknown: nothing was signed\./;
    assert.match(await refusal(executeTrade(deps, { sell: "tao", buy: 64, amount: "0.5" })), unmeasured);
    assert.match(await refusal(executeTrade(deps, { sell: "tao", buy: 64, amount: "0.5", dryRun: true })), unmeasured);
    assert.equal(node.count("author_submitExtrinsic"), 0);
    assert.equal((await executeTrade(deps, { sell: "tao", buy: 0, amount: "0.5" })).status, "included", "root has no pool to simulate");
  });
});

describe("a Staking proxy", () => {
  it("trades another account's funds once that account granted it, the call forced through the Staking type", async () => {
    const { node, address, trade } = setup({ acts_for: OTHER });
    node.free.set(OTHER, 10n * TAO);
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.5" })),
      new RegExp(
        `^${OTHER} has not granted this wallet a Staking proxy\\. Its owner grants one with Proxy\\.add_proxy\\(${address}, Staking, 0\\)`,
      ),
    );
    node.proxies.set(OTHER, [{ delegate: address, type: 8, delay: 5 }]);
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.5" })),
      /has not granted this wallet a Staking proxy/,
      "a delayed grant cannot trade",
    );
    node.proxies.set(OTHER, [{ delegate: address, type: 0, delay: 0 }]);
    assert.match(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.5" })),
      /has not granted this wallet a Staking proxy/,
      "a wider grant is not used",
    );
    node.proxies.set(OTHER, [{ delegate: address, type: 8, delay: 0 }]);
    node.include = () => [
      event.record(1, event.stake("StakeAdded", OTHER, VALIDATOR, 499_750_000n, 7n * TAO, 64)),
      event.record(1, event.proxyOk()),
      event.record(1, event.success()),
    ];
    const result = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.deepEqual([result.status, result.account, result.signer, result.call.through_staking_proxy], ["included", OTHER, address, true]);
    const inner = encodeCall({
      method: "add_stake_limit",
      hotkey: decodeAddress(VALIDATOR),
      netuid: 64,
      amount: TAO / 2n,
      limit: 68_719_422n,
    });
    assert.equal(signedCall(node.submitted[0] ?? "", address), toHex(throughStakingProxy(decodeAddress(OTHER), inner)));
  });

  it("reports the inner call's failure under the proxy's own success, and needs TAO of its own for the fee", async () => {
    const { node, address, home, trade } = setup({ acts_for: OTHER });
    node.free.set(OTHER, 10n * TAO);
    node.proxies.set(OTHER, [{ delegate: address, type: 8, delay: 0 }]);
    node.include = () => [event.record(1, event.proxyErr(7, 84)), event.record(1, event.success())];
    const failed = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.deepEqual([failed.status, failed.error], ["failed", 'the node says "SubtensorModule.SlippageTooHigh"']);
    assert.match(failed.note, /its call failed: nothing was traded, the fee was paid, and the trade still counts in the day's cap/);
    assert.equal(readJournal(home, "finney")[0]?.status, "failed");
    node.free.set(address, 0n);
    assert.equal(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.5" })),
      `The wallet ${address} holds no TAO to pay the transaction fee: the user funds it first.`,
    );
  });
});

describe("after the signature", () => {
  it("reports the node's refusal as one, in words, and counts it all the same, since only the node says it did not land", async () => {
    const { node, home, trade } = setup();
    node.verdict = () => ({ error: { code: 1010, message: "Invalid Transaction", data: "Custom error: 8" } });
    const result = await trade({ sell: "tao", buy: 64, amount: "0.9" });
    assert.equal(result.status, "refused");
    assert.match(result.error ?? "", /^SlippageTooHigh: the trade would move the price past its limit/);
    assert.match(result.note, /nothing moved, and no fee was paid\. .*the trade still counts in the day's cap/);
    assert.equal(readJournal(home, "finney")[0]?.status, "refused");
    node.verdict = () => undefined;
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "0.9" })).caps.spent_tao_24h, "0.9");
  });

  it("follows a transaction answered with a code no pool gives, since a gateway may have passed it on", async () => {
    const { node, trade } = setup();
    node.verdict = () => ({ error: { code: -32603, message: "Internal error" }, landed: true });
    const result = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.deepEqual([result.status, result.block], ["included", 1001]);
  });

  it("says that the node did not confirm a transaction, and why, until a block settles it", async () => {
    const { node, home, deps } = setup();
    node.verdict = () => ({ error: { code: -32603, message: "Internal error" } });
    const result = await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    assert.equal(result.status, "submitted");
    assert.match(result.error ?? "", /^author_submitExtrinsic .*Internal error/);
    assert.match(result.note, /^The node did not confirm that it took the transaction, which is not seen in a block yet: it can land/);
    assert.deepEqual([readJournal(home, "finney")[0]?.status, readJournal(home, "finney")[0]?.error], ["submitted", result.error]);
    node.blocks.set(1002, { extrinsics: [node.submitted[0] ?? ""], events: event.list(event.record(0, event.success())) });
    assert.deepEqual(await settlePending(deps), []);
    assert.deepEqual([readJournal(home, "finney")[0]?.status, readJournal(home, "finney")[0]?.error], ["included", undefined]);
  });

  it("holds the day's cap against a node that lands the trades it says it refused", async () => {
    const { node, trade } = setup({ max_tao_per_day: 2 });
    node.verdict = () => ({ error: { code: 1010, message: "Invalid Transaction" }, landed: true });
    for (const _ of [1, 2]) assert.equal((await trade({ sell: "tao", buy: 64, amount: "1" })).status, "refused");
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "1" })), /above the policy's max_tao_per_day of 2/);
    assert.equal(node.submitted.length, 2);
  });

  it("signs nothing with a nonce that is not one", async () => {
    const { node, home, trade } = setup();
    for (const nonce of ["49900000000", 49_900_000_000, 1.5, -1, null]) {
      node.nonce = nonce as number;
      await assert.rejects(
        trade({ sell: "tao", buy: 64, amount: "0.5" }),
        /node\.test gave no readable nonce: nothing is signed without one/,
      );
    }
    assert.deepEqual([node.submitted, readJournal(home, "finney")], [[], []]);
  });

  it("reads each block once while it follows a trade", async () => {
    const { node, deps } = setup();
    node.include = undefined;
    await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    const read = node.calls.filter((call) => call.method === "chain_getBlock").map((call) => call.params[0]);
    assert.deepEqual(read, [blockHash(1001), blockHash(1002)]);
  });

  it("follows a transaction whose answer was lost, and finds it in its block", async () => {
    const { node, trade } = setup();
    node.verdict = () => ({ drop: true });
    const result = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.deepEqual([result.status, result.block], ["included", 1001]);
  });

  it("says a trade is still settling rather than send it twice, then settles it when its block comes", async () => {
    const { node, address, home, deps, trade } = setup();
    node.include = undefined;
    const sent = await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    assert.equal(sent.status, "submitted");
    assert.match(sent.note, /it can land until block 1031\. get_wallet settles it.*do not send the trade again before/);
    const priced = () => node.calls.filter((call) => call.params[0] === "SwapRuntimeApi_current_alpha_price").length;
    const before = priced();
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "0.1" })), /An earlier trade of this wallet is still settling/);
    assert.equal(priced(), before, "the trade is priced only once the earlier one is settled");
    assert.equal(node.submitted.length, 1);
    assert.equal(
      (await trade({ sell: "tao", buy: 64, amount: "0.6", dryRun: true })).caps.spent_tao_24h,
      "0.5",
      "it counts until it is settled",
    );

    node.best = 1004;
    node.blocks.set(1003, {
      extrinsics: ["0x280402000b00", node.submitted[0] ?? ""],
      events: event.list(event.record(1, event.stake("StakeAdded", address, VALIDATOR, 1n, 2n, 64)), event.record(1, event.success())),
    });
    assert.deepEqual(await settlePending(deps), []);
    const [entry] = readJournal(home, "finney");
    assert.deepEqual([entry?.status, entry?.block, entry?.index], ["included", 1003, 1]);
    node.include = () => [event.record(1, event.success())];
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "0.1" })).status, "included");
  });

  it("drops a trade that never landed once the chain finalized past its lifetime", async () => {
    const { node, home, deps } = setup();
    node.include = undefined;
    await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    node.best = 1040;
    node.finalized = 1031;
    assert.equal((await settlePending(deps)).length, 1, "the last block it can land in has just become final: the next one settles it");
    node.finalized = 1032;
    assert.deepEqual(await settlePending(deps), []);
    assert.deepEqual(
      [readJournal(home, "finney")[0]?.status, readJournal(home, "finney")[0]?.error],
      ["expired", "never included: its lifetime ended"],
    );
    assert.equal((await executeTrade(deps, { sell: "tao", buy: 64, amount: "0.6", dryRun: true })).caps.spent_tao_24h, "0.5");
  });

  it("is not held up for good by a node that put the trade's birth far ahead, and still counts it", async () => {
    const { node, home, deps } = setup();
    node.include = undefined;
    node.finalized = 9_000_000;
    await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    node.finalized = 1000;
    const after = (minutes: number) => ({ ...deps, now: () => new Date(NOW.getTime() + minutes * 60_000) });
    assert.equal((await settlePending(after(59))).length, 1);
    assert.deepEqual(await settlePending(after(61)), []);
    assert.match(readJournal(home, "finney")[0]?.error ?? "", /^signed at a block that the chain had not reached an hour later/);
    assert.equal((await executeTrade(after(61), { sell: "tao", buy: 64, amount: "0.6", dryRun: true })).caps.spent_tao_24h, "0.5");
  });

  it("waits for a trade as long as the chain stands still within its lifetime, and settles it once it moves", async () => {
    const { node, home, deps } = setup();
    node.include = undefined;
    await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    node.finalized = 1003;
    node.best = 1003;
    const later = { ...deps, now: () => new Date(NOW.getTime() + 5 * 3_600_000) };
    assert.equal((await settlePending(later)).length, 1);
    node.best = 1004;
    node.blocks.set(1004, { extrinsics: [node.submitted[0] ?? ""], events: event.list(event.record(0, event.success())) });
    assert.deepEqual(await settlePending(later), []);
    assert.deepEqual([readJournal(home, "finney")[0]?.status, readJournal(home, "finney")[0]?.block], ["included", 1004]);
  });

  it("does not give up a trade while a block it could be in was not searched", async () => {
    const { node, home, deps } = setup();
    node.include = undefined;
    await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    node.blocks.set(1031, {
      extrinsics: ["0x280402000b00", node.submitted[0] ?? ""],
      events: event.list(event.record(1, event.success())),
    });
    // A node behind the others: its best block is under what another one called final.
    node.finalized = 1033;
    node.best = 1029;
    await assert.rejects(settlePending(deps), /does not serve block 1030 yet/);
    assert.equal(readJournal(home, "finney")[0]?.status, "submitted", "not expired on a search that stopped short");
    node.best = 1040;
    assert.deepEqual(await settlePending(deps), []);
    assert.deepEqual([readJournal(home, "finney")[0]?.status, readJournal(home, "finney")[0]?.block], ["included", 1031]);
  });

  it("counts a trade found in a block whose events the node no longer serves, and trades again", async () => {
    const { node, home, deps } = setup();
    node.include = undefined;
    await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.5" });
    node.best = 1004;
    node.blocks.set(1003, { extrinsics: ["0x280402000b00", node.submitted[0] ?? ""], events: event.list() });
    let answer: "lost" | "discarded" = "lost";
    const rpc = new Rpc("https://node.test", {
      spacingMs: 0,
      sleep: async () => {},
      fetch: async (url, init) => {
        const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
        if (method !== "state_getStorage" || params[1] !== blockHash(1003)) return node.fetch(url, init);
        if (answer === "lost") throw new Error("socket hang up");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, error: { code: 4003, message: "Client error", data: "State already discarded" } }),
        );
      },
    });
    const pruned = { ...deps, chain: new Chain("finney", rpc) };
    await assert.rejects(settlePending(pruned), /got no answer/);
    assert.equal(readJournal(home, "finney")[0]?.status, "submitted", "an answer that may still come settles nothing");
    answer = "discarded";
    assert.deepEqual(await settlePending(pruned), []);
    const [entry] = readJournal(home, "finney");
    assert.deepEqual([entry?.status, entry?.block], ["included", 1003]);
    assert.match(entry?.error ?? "", /^in a block whose events this node no longer serves: counted as traded/);
    node.include = () => [event.record(1, event.success())];
    const next = await executeTrade(pruned, { sell: "tao", buy: 64, amount: "0.1" });
    assert.deepEqual([next.status, next.caps.spent_tao_24h], ["included", "0.5"]);
  });

  it("follows a transaction the node says it already holds or has set aside, neither being a refusal", async () => {
    const { node, home, deps, trade } = setup();
    node.verdict = () => ({ error: { code: 1013, message: "Transaction Already Imported" }, landed: true });
    const held = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.deepEqual([held.status, held.block], ["included", 1001]);
    node.verdict = () => ({ error: { code: 1012, message: "Transaction is temporarily banned" } });
    const banned = await executeTrade({ ...deps, watchMs: 30 }, { sell: "tao", buy: 64, amount: "0.1" });
    assert.equal(banned.status, "submitted");
    assert.equal(readJournal(home, "finney")[1]?.status, "submitted", "it stays counted until the chain settles it");
  });

  it("says what became of a trade even when the journal can no longer be written", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async () => {
    const { node, home, trade } = setup();
    const journal = join(home, "journal-finney.jsonl");
    node.include = () => {
      chmodSync(journal, 0o400);
      return [event.record(1, event.success())];
    };
    const result = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    chmodSync(journal, 0o600);
    assert.equal(result.status, "included");
    assert.match(
      result.note,
      /^Included in block 1001, not yet final\. The journal could not be written: it still holds this trade as sent/,
    );
    assert.equal(readJournal(home, "finney")[0]?.status, "submitted", "the trade stays counted");
  });

  it("runs the trades of one wallet one after the other, so the second sees what the first used", async () => {
    const { node, trade } = setup({ max_tao_per_day: 1.5 });
    const [first, second] = await Promise.allSettled([
      trade({ sell: "tao", buy: 64, amount: "1" }),
      trade({ sell: "tao", buy: 64, amount: "1" }),
    ]);
    assert.equal(first.status === "fulfilled" && first.value.status, "included");
    assert.ok(second.status === "rejected" && /max_tao_per_day of 1\.5/.test(String(second.reason)));
    assert.equal(node.submitted.length, 1);
  });

  it("signs nothing without a wallet, or for a node of another chain", async () => {
    const home = tempHome();
    const node = new FakeNode();
    const deps: TradeDeps = { chain: node.chain(), home, password: undefined, sleep: async () => {} };
    assert.equal(await refusal(executeTrade(deps, { sell: "tao", buy: 64, amount: "1" })), "No wallet yet: call create_wallet first.");
    const other = setup();
    other.node.genesis = NETWORKS.testnet.genesisHash;
    await assert.rejects(other.trade({ sell: "tao", buy: 64, amount: "0.1" }), /serves another chain than Bittensor/);
    assert.equal(other.node.submitted.length, 0);
  });
});

describe("two signers on one folder", () => {
  const theirs = (status: JournalEntry["status"], tao: bigint): JournalEntry => ({
    time: NOW.toISOString(),
    hash: "0xf00d",
    status,
    kind: "stake",
    sell: "tao",
    buy: 64,
    amount: tao.toString(),
    tao_value: tao.toString(),
    account: OTHER,
    method: "add_stake_limit",
    birth: 1000,
    transaction: "0x00",
  });
  /** Another process writes its line once this one has passed its checks, while this one reads its nonce. */
  function racing(started: ReturnType<typeof setup>, line: JournalEntry): TradeDeps {
    return { ...started.deps, chain: whileReadingTheNonce(started.node, () => appendJournal(started.home, "finney", line)) };
  }
  const refusedAsSecond = "Another taoswap-signer process is trading with this wallet: nothing was sent. Try again in a minute.";

  it("sends nothing when another process signed since its checks, so one trade at most is unsettled", async () => {
    const started = setup();
    const deps = racing(started, theirs("submitted", TAO / 2n));
    assert.equal(await refusal(executeTrade(deps, { sell: "tao", buy: 64, amount: "0.5" })), refusedAsSecond);
    assert.equal(started.node.submitted.length, 0);
    const mine = readJournal(started.home, "finney").find((entry) => entry.hash !== "0xf00d");
    assert.deepEqual(
      [mine?.status, mine?.tao_value, mine?.error],
      ["refused", "0", "not sent: another taoswap-signer process traded with this wallet"],
      "a trade never sent counts for nothing",
    );
  });

  it("sends nothing when the other's trade takes the day past its cap, and what still fits goes through", async () => {
    const started = setup({ max_tao_per_day: 1.2 });
    const deps = racing(started, theirs("included", (TAO * 8n) / 10n));
    assert.equal(await refusal(executeTrade(deps, { sell: "tao", buy: 64, amount: "0.5" })), refusedAsSecond);
    assert.equal(started.node.submitted.length, 0);
    const fits = await executeTrade(deps, { sell: "tao", buy: 64, amount: "0.3" });
    assert.deepEqual([fits.status, fits.caps.spent_tao_24h], ["included", "0.8"]);
  });
});

describe("amounts", () => {
  it("convert between decimals and rao without a float", () => {
    assert.equal(toRao("1.5"), 1_500_000_000n);
    assert.equal(toRao("0.000000001"), 1n);
    assert.equal(toRao("21000000"), 21_000_000n * TAO);
    assert.equal(fromRao(1_500_000_000n), "1.5");
    assert.equal(fromRao(1n), "0.000000001");
    assert.equal(fromRao(0n), "0");
    assert.equal(fromRao(68_039_032n), "0.068039032");
    assert.throws(() => toRao("1,5"), Refused);
  });
});
