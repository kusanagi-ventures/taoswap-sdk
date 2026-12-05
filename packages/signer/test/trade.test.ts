import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { verify } from "@scure/sr25519";
import { Chain, NETWORKS } from "../src/chain.ts";
import { decodeAddress } from "../src/hash.ts";
import { encodeCall, extensionBytes, throughStakingProxy } from "../src/pins.ts";
import { Rpc } from "../src/rpc.ts";
import { concat, fromHex, toHex } from "../src/scale.ts";
import { createWallet, loadPolicy, type Policy, policyFile, Refused, readJournal } from "../src/store.ts";
import { executeTrade, fromRao, settlePending, type TradeDeps, type TradeRequest, toRao } from "../src/trade.ts";
import { blockHash, event, FakeNode, metadata, OTHER, SECOND_VALIDATOR, takeApart, tempHome, VALIDATOR } from "./helpers.ts";

const TAO = 1_000_000_000n;
const NOW = new Date("2026-12-05T12:00:00Z");

function setup(policy: Partial<Policy> = {}) {
  const home = tempHome();
  const { address } = createWallet(home, undefined);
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
    specVersion: 498,
    transactionVersion: 2,
    genesisHash: fromHex(NETWORKS.finney.genesisHash),
    birth: { number: 1000, hash: fromHex(blockHash(1000)) },
    nonce,
  };
  const { extra, implicit } = extensionBytes(metadata.extrinsic.extensions, context);
  assert.equal(toHex(rest.subarray(0, extra.length)), toHex(extra));
  const call = rest.subarray(extra.length);
  assert.ok(verify(concat(call, extra, implicit), signature, signer), "the signature covers the call, the nonce, the era and the chain");
  return toHex(call);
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
      args: { hotkey: VALIDATOR, netuid: 64, amount_staked: "500000000", limit_price: "68719423", allow_partial: false },
      through_staking_proxy: false,
    });
    assert.deepEqual(result.limit, {
      price: "0.068719423",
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
      toHex(encodeCall({ method: "add_stake_limit", hotkey: decodeAddress(VALIDATOR), netuid: 64, amount: TAO / 2n, limit: 68_719_423n })),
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
    assert.equal(tight.call.args.limit_price, "68209130", "ceil(68039032 x 1.0025)");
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

  it("is read at each trade, and a file that does not read whole stops everything", async () => {
    const { home, trade } = setup();
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "2", dryRun: true })), /max_tao_per_trade of 1/);
    writeFileSync(policyFile(home, "finney"), JSON.stringify({ ...loadPolicy(home, "finney"), max_tao_per_trade: 2 }));
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "2", dryRun: true })).status, "dry_run");
    writeFileSync(policyFile(home, "finney"), "{");
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "0.1" })), /is not valid JSON\. Nothing is signed/);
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
      ["included", "remove_stake_limit", "10000000000", "67358641", "0.680050124"],
    );
    assert.deepEqual(part.expected, { receive: "0.680050124", unit: "TAO" });
    assert.equal(part.trade.hotkey, VALIDATOR);
    const whole = await trade({ sell: 64, buy: "tao", amount: "all", tolerancePercent: 0.5 });
    assert.deepEqual(
      [whole.call.method, whole.call.args, whole.trade.amount],
      ["remove_stake_full_limit", { hotkey: VALIDATOR, netuid: 64, limit_price: "67698836" }, "40"],
    );
    assert.equal(
      signedCall(node.submitted[1] ?? "", address),
      toHex(encodeCall({ method: "remove_stake_full_limit", hotkey: decodeAddress(VALIDATOR), netuid: 64, limit: 67_698_836n })),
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
      limit_price: "349211316",
      allow_partial: false,
    });
    assert.deepEqual(swap.limit, {
      price: "0.349211316",
      unit: "alpha of subnet 64 per alpha of subnet 18",
      tolerance_percent: 1,
      reference_price: "0.352738704",
      price_after: "0.35273872",
    });
    assert.equal(swap.tao_value, "1.1994", "50 alpha at 0.024, less the pool's fee");
    assert.equal(swap.trade.kind, "swap");
    assert.equal(
      signedCall(node.submitted[0] ?? "", address),
      toHex(
        encodeCall({
          method: "swap_stake_limit",
          hotkey: decodeAddress(SECOND_VALIDATOR),
          origin: 18,
          destination: 64,
          amount: 50n * TAO,
          limit: 349_211_316n,
        }),
      ),
    );
    node.positions.set(address, [{ hotkey: VALIDATOR, netuid: 0, stake: 5n * TAO }]);
    assert.match(await refusal(trade({ sell: 0, buy: 64, amount: "1" })), /A swap with root on one side has no price-limited call/);
    const root = await trade({ sell: 0, buy: "tao", amount: "all" });
    assert.deepEqual([root.call.method, root.call.args.amount_unstaked, root.limit], ["remove_stake", "5000000000", undefined]);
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

  it("is signed all the same when the node cannot simulate it, the chain's own limit still holding", async () => {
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
    const result = await executeTrade(deps, { sell: "tao", buy: 64, amount: "0.5" });
    assert.deepEqual([result.status, result.expected, result.limit?.price_after], ["included", undefined, undefined]);
    assert.equal(result.limit?.price, "0.068719423");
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
      limit: 68_719_423n,
    });
    assert.equal(signedCall(node.submitted[0] ?? "", address), toHex(throughStakingProxy(decodeAddress(OTHER), inner)));
  });

  it("reports the inner call's failure under the proxy's own success, and needs TAO of its own for the fee", async () => {
    const { node, address, home, trade } = setup({ acts_for: OTHER });
    node.free.set(OTHER, 10n * TAO);
    node.proxies.set(OTHER, [{ delegate: address, type: 8, delay: 0 }]);
    node.include = () => [event.record(1, event.proxyErr(7, 84)), event.record(1, event.success())];
    const failed = await trade({ sell: "tao", buy: 64, amount: "0.5" });
    assert.deepEqual([failed.status, failed.error], ["failed", "SubtensorModule.SlippageTooHigh"]);
    assert.match(failed.note, /its call failed: nothing was traded, and the fee was paid/);
    assert.equal(readJournal(home, "finney")[0]?.status, "failed");
    node.free.set(address, 0n);
    assert.equal(
      await refusal(trade({ sell: "tao", buy: 64, amount: "0.5" })),
      `The wallet ${address} holds no TAO to pay the transaction fee: the user funds it first.`,
    );
  });
});

describe("after the signature", () => {
  it("reports the node's refusal as one, in words, and counts nothing against the caps", async () => {
    const { node, home, trade } = setup();
    node.verdict = () => ({ error: { code: 1010, message: "Invalid Transaction", data: "Custom error: 8" } });
    const result = await trade({ sell: "tao", buy: 64, amount: "0.9" });
    assert.equal(result.status, "refused");
    assert.match(result.error ?? "", /^SlippageTooHigh: the trade would move the price past its limit/);
    assert.match(result.note, /nothing moved, and no fee was paid/);
    assert.equal(readJournal(home, "finney")[0]?.status, "refused");
    node.verdict = () => undefined;
    assert.equal((await trade({ sell: "tao", buy: 64, amount: "0.9" })).caps.spent_tao_24h, "0");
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
    assert.match(sent.note, /it can land until block 1032\. get_wallet settles it.*do not send the trade again before/);
    assert.match(await refusal(trade({ sell: "tao", buy: 64, amount: "0.1" })), /An earlier trade of this wallet is still settling/);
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
    node.finalized = 1032;
    assert.equal((await settlePending(deps)).length, 1, "the last block it can land in is not final yet");
    node.finalized = 1033;
    assert.deepEqual(await settlePending(deps), []);
    assert.deepEqual(
      [readJournal(home, "finney")[0]?.status, readJournal(home, "finney")[0]?.error],
      ["expired", "never included: its lifetime ended"],
    );
    assert.equal((await executeTrade(deps, { sell: "tao", buy: 64, amount: "0.6", dryRun: true })).caps.spent_tao_24h, "0");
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
