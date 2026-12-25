import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Taoswap } from "taoswap";
import { actionTools, SIGNERS } from "../src/actions.ts";
import { HOUSE_HOTKEY, priceToRao, toRao, tradeCall, type UnsignedCall } from "../src/call.ts";
import { indexOperations, matchOperation } from "../src/catalog.ts";
import {
  DEFAULT_FEE,
  estimateLimit,
  estimateTrade,
  feeRate,
  leastStake,
  priceMovePercent,
  servedFee,
  taoMoved,
  tradeFee,
} from "../src/estimate.ts";
import { createServer, INSTRUCTIONS } from "../src/server.ts";
import { addressProblem } from "../src/ss58.ts";
import { onChain } from "./chain.ts";
import { connect, json, manifest, mockServer, schema, type ToolResult, textOf } from "./helpers.ts";

const operations = indexOperations(schema, manifest);
const DEFAULT_FEE_RATE = feeRate(DEFAULT_FEE);
// The first row of the schema's example of /v2/subnets/64/validators/, and the Opentensor Foundation's hotkey, a validator elsewhere.
const validator = "5DU1dvXbvjVRs5omKrbZzLNB6ZL9uNnzQrS1H8MFcSdFS7ww";
const stranger = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
const recipient = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const polkadot = "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5";
const corrupt = (address: string) => `${address.slice(0, -1)}${address.endsWith("4") ? "5" : "4"}`;
const utm = "utm_source=taoswap-mcp&utm_medium=mcp";

const subnets: Record<string, Record<string, unknown>> = {
  "0": { id: 0, price: 1, root_in_pool: null, alpha_in_pool: null },
  "18": { id: 18, price: 0.024, root_in_pool: 60_000, alpha_in_pool: 2_500_000 },
  "64": { id: 64, price: 0.068039032, root_in_pool: 200927.437081432, alpha_in_pool: 2953120.18368987 },
};
/** The same pools in rao, as the chain holds them. */
const reserves = Object.fromEntries(
  [18, 64].map((netuid) => {
    const { root_in_pool, alpha_in_pool } = subnets[netuid] as Record<string, number>;
    return [netuid, { tao: BigInt(Math.round((root_in_pool ?? 0) * 1e9)), alpha: BigInt(Math.round((alpha_in_pool ?? 0) * 1e9)) }];
  }),
);
const notFound = { error: true, code: "RESOURCE_NOT_FOUND", message: "Not found", detail: null };

/** Subnets 0, 18 and 64, and the validators of 64; any other subnet answers 404, as the API does. */
function api(request: Request): Response {
  const path = new URL(request.url).pathname;
  const [, netuid, validators] = /^\/v2\/subnets\/(\d+)\/(validators\/)?$/.exec(path) ?? [];
  const row = netuid === undefined ? undefined : subnets[netuid];
  if (!row) return json(notFound, 404);
  if (!validators) return json(row);
  const results = netuid === "64" ? [{ hotkey: "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u" }, { hotkey: validator }] : [];
  return json({ netuid: Number(netuid), results, pagination: { page: 1, page_size: 500, has_next: false, total_count: results.length } });
}

const structured = (result: ToolResult) => {
  assert.notEqual(result.isError, true, textOf(result));
  return result.structuredContent as {
    url: string;
    action: object;
    estimate?: Record<string, unknown>;
    checks: { check: string; url?: string }[];
  };
};

/** Every request a tool sent is a GET of an operation the tool declares, all of them in the manifest. */
function onlyDeclared(tool: string, requests: Request[]) {
  const declared = actionTools.find((t) => t.name === tool)?.operations ?? [];
  for (const request of requests) {
    assert.equal(request.method, "GET");
    const operation = matchOperation(operations, new URL(request.url).pathname)?.path;
    assert.ok(operation && declared.includes(operation), `${tool} called ${request.url}`);
    assert.ok(manifest.operations[operation]?.mcp.includes(tool), `${operation} lists ${tool} in openapi/manifest.json`);
  }
}

describe("prepare_trade", () => {
  it("links a stake once the subnet and the validator check out, with an indicative estimate", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_trade", { sell: "tao", buy: 64, amount: 10, hotkey: validator });
    const out = structured(result);
    assert.equal(out.url, `https://taoswap.org/?sell=tao&buy=64&amount=10&hotkey=${validator}&${utm}`);
    assert.deepEqual(out.action, { type: "stake", sell: "tao", buy: 64, amount: "10", amount_unit: "TAO", hotkey: validator });
    const spot = 10 / 0.068039032;
    const receive = out.estimate?.receive as number;
    assert.ok(receive < spot * (1 - DEFAULT_FEE_RATE) && receive > spot * 0.999, String(receive));
    assert.equal(out.estimate?.receive_unit, "alpha of subnet 64");
    assert.deepEqual(out.estimate?.prices, { "64": 0.068039032 });
    assert.equal(out.estimate?.fee_percent, 0.0503548);
    assert.match(String(out.estimate?.note), /Indicative.*The app shows the live quote, slippage and fees before the user signs\./);
    assert.deepEqual(
      out.checks.map((c) => c.check),
      [
        `hotkey ${validator} is a Bittensor address: SS58 prefix 42, checksum valid`,
        "subnet 64 exists",
        `hotkey ${validator} is a validator of subnet 64`,
      ],
    );
    assert.deepEqual(
      session.requests.map((r) => r.url),
      [
        "https://api.taoswap.org/v2/subnets/64/?omit=neurons%2Cconviction%2Chyperparameters",
        "https://api.taoswap.org/v2/subnets/64/validators/?page_size=500",
      ],
    );
    assert.deepEqual(
      out.checks.map((c) => c.url),
      [undefined, ...session.requests.map((r) => r.url)],
    );
    const text = textOf(result);
    assert.match(text, new RegExp(`^Link for the user to open, review and sign in their own wallet: ${out.url.replaceAll("?", "\\?")}\n`));
    assert.match(text, new RegExp(`Stakes 10 TAO into subnet 64, with validator ${validator}\\.`));
    assert.match(text, /about 146\.\d+ alpha of subnet 64/);
    onlyDeclared("prepare_trade", session.requests);
    await session.close();
  });

  it("reads the fee of the pool that takes it, and the least stake that follows", async () => {
    const session = await mockServer((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/subnets/64/") return json({ ...subnets["64"], swap_fee_rate: 655 });
      // A price and a fee, and no reserves.
      if (pathname === "/v2/subnets/18/") return json({ ...subnets["18"], alpha_in_pool: null, swap_fee_rate: 655 });
      return api(request);
    });
    const trade = async (args: Record<string, unknown>) => {
      const result = await session.call("prepare_trade", args);
      return { ...structured(result), text: textOf(result) };
    };
    const refused = async (args: Record<string, unknown>) => textOf(await session.call("prepare_trade", args));
    const stake = await trade({ sell: "tao", buy: 64, amount: 10, hotkey: validator });
    assert.equal(stake.estimate?.fee_percent, 0.999466);
    assert.match(stake.text, /The pool's fee, 0\.999%, is left out/);
    assert.equal((await trade({ sell: 64, buy: "tao", amount: 500 })).estimate?.fee_percent, 0.999466);
    // It moves the price by 0.998%, within the tolerance of 1%, and by 1.007% at the default fee.
    assert.doesNotMatch((await trade({ sell: "tao", buy: 64, amount: 1010, hotkey: validator })).text, /the call would fail/);
    assert.match(
      await refused({ sell: "tao", buy: 64, amount: "0.00202" }),
      /once the pool's fee is off: 0\.002021 TAO at least into subnet 64\./,
    );
    await trade({ sell: "tao", buy: 64, amount: "0.002021" });
    const blind = await trade({ sell: "tao", buy: 18, amount: 1 });
    assert.equal(blind.estimate, undefined);
    assert.match(blind.text, /The pool's fee, 0\.999%, is left out/, "read without the reserves");
    assert.match(await refused({ sell: "tao", buy: 18, amount: "0.00202" }), /0\.002021 TAO at least into subnet 18\./);
    assert.match(await refused({ sell: "tao", buy: 0, amount: "0.0019" }), /^The chain takes no stake under 0\.002 TAO\. Ask the user/);
    await session.close();
    const unread = await mockServer(api);
    const usual = await unread.call("prepare_trade", { sell: "tao", buy: 64, amount: 10, hotkey: validator });
    assert.match(textOf(usual), /The pool's fee, 0\.0504% by default, is left out/);
    await unread.close();
  });

  it("never calls one for one a trade through a pool that takes no fee", async () => {
    const session = await mockServer((request) => {
      const answer = /^\/v2\/subnets\/64\/$/.test(new URL(request.url).pathname);
      return answer ? json({ ...subnets["64"], swap_fee_rate: 0 }) : api(request);
    });
    const free = await session.call("prepare_trade", { sell: "tao", buy: 64, amount: 10 });
    assert.equal(structured(free).estimate?.fee_percent, 0);
    assert.match(textOf(free), /Indicative estimate: about 14\d\.\d+ alpha of subnet 64/);
    const swap = async (sell: number, buy: number) => structured(await session.call("prepare_trade", { sell, buy, amount: 500 })).estimate;
    assert.equal((await swap(64, 18))?.fee_percent, 0, "the fee of the subnet sold");
    assert.equal((await swap(18, 64))?.fee_percent, 0.0503548);
    const root = await session.call("prepare_trade", { sell: "tao", buy: 0, amount: 10 });
    assert.match(textOf(root), /Receives 10 TAO staked on root, one for one/);
    await session.close();
  });

  it("refuses a subnet that does not exist, and prepares no link", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_trade", { sell: "tao", buy: 999, amount: 1 });
    assert.equal(result.isError, true);
    assert.match(
      textOf(result),
      /^Subnet 999 does not exist: GET https:\/\/api\.taoswap\.org\/v2\/subnets\/999\/.* answered 404\. No link was prepared\.$/,
    );
    assert.equal(result.structuredContent, undefined);
    const swap = await session.call("prepare_trade", { sell: 999, buy: 64, amount: 1, hotkey: validator });
    assert.match(textOf(swap), /^Subnet 999 does not exist/);
    await session.close();
  });

  it("refuses a stake whose hotkey is not a validator of the subnet bought", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_trade", { sell: "tao", buy: 64, amount: 1, hotkey: stranger });
    assert.equal(result.isError, true);
    assert.match(textOf(result), new RegExp(`^hotkey ${stranger} is not a validator of subnet 64 \\(GET .*/v2/subnets/64/validators/`));
    assert.match(textOf(result), /leave hotkey out to let the app pick\. No link was prepared\.$/);
    const root = await session.call("prepare_trade", { sell: "tao", buy: 0, amount: 1, hotkey: validator });
    assert.match(textOf(root), /^hotkey \S+ is not a validator of subnet 0 /);
    assert.equal(root.isError, true);
    await session.close();
  });

  it("links an unstake or a swap whose hotkey is missing from the validators of the subnet sold, and says so", async () => {
    const session = await mockServer(api);
    const note = (hotkey: string, netuid: number) =>
      `hotkey ${hotkey} is not among subnet ${netuid}'s validators today; taoswap.org checks that the user holds a position with it`;
    const unstake = await session.call("prepare_trade", { sell: 64, buy: "tao", amount: 1, hotkey: stranger });
    const out = structured(unstake);
    assert.equal(out.url, `https://taoswap.org/?sell=64&buy=tao&amount=1&hotkey=${stranger}&${utm}`);
    assert.deepEqual(out.checks.at(-1), {
      check: note(stranger, 64),
      url: "https://api.taoswap.org/v2/subnets/64/validators/?page_size=500",
    });
    assert.doesNotMatch(textOf(unstake).split("\n")[3] ?? "", /not among/, "the Checked line lists what passed");
    assert.equal(
      textOf(unstake).split("\n")[4],
      `Hotkey ${stranger} is not among subnet 64's validators today; taoswap.org checks that the user holds a position with it.`,
    );
    const swap = structured(await session.call("prepare_trade", { sell: 64, buy: 18, amount: 1, hotkey: stranger }));
    assert.equal(swap.checks.at(-1)?.check, note(stranger, 64));
    const root = await session.call("prepare_trade", { sell: 0, buy: "tao", amount: 1, hotkey: validator });
    assert.equal(structured(root).url, `https://taoswap.org/?sell=root&buy=tao&amount=1&hotkey=${validator}&${utm}`);
    assert.match(textOf(root), new RegExp(`Hotkey ${validator} is not among subnet 0's validators today`));
    assert.ok(
      session.requests.some((request) => new URL(request.url).pathname === "/v2/subnets/0/validators/"),
      "the API names root 0",
    );
    await session.close();
  });

  it("refuses a mistyped or foreign hotkey and a malformed trade before any request", async () => {
    const session = await mockServer(api);
    const typo = await session.call("prepare_trade", { sell: "tao", buy: 64, amount: 1, hotkey: corrupt(validator) });
    assert.match(textOf(typo), /fails its checksum: a character is wrong\. No link was prepared\.$/);
    const foreign = await session.call("prepare_trade", { sell: "tao", buy: 64, amount: 1, hotkey: polkadot });
    assert.match(textOf(foreign), /hotkey must be a Bittensor SS58 address/);
    const same = await session.call("prepare_trade", { sell: "tao", buy: "tao", amount: 1 });
    assert.match(textOf(same), /two different assets/);
    const decimals = await session.call("prepare_trade", { sell: 64, buy: "tao", amount: "0.0000001" });
    assert.match(textOf(decimals), /amount must be a positive decimal with at most 6 decimals/);
    const negative = await session.call("prepare_trade", { sell: 64, buy: "tao", amount: -5 });
    assert.match(textOf(negative), /amount must be a positive decimal/);
    const range = await session.call("prepare_trade", { sell: "tao", buy: 70000, amount: 1 });
    for (const result of [typo, foreign, same, decimals, negative, range]) assert.equal(result.isError, true);
    assert.equal(session.requests.length, 0);
    await session.close();
  });

  it("estimates an unstake, a swap between subnets and a stake on root, each in the asset it receives", async () => {
    const session = await mockServer(api);
    const unstake = structured(await session.call("prepare_trade", { sell: 64, buy: "tao", amount: "100.50" }));
    assert.equal(unstake.url, `https://taoswap.org/?sell=64&buy=tao&amount=100.5&${utm}`);
    assert.deepEqual(unstake.action, { type: "unstake", sell: 64, buy: "tao", amount: "100.5", amount_unit: "alpha of subnet 64" });
    assert.equal(unstake.estimate?.receive_unit, "TAO");
    assert.ok((unstake.estimate?.receive as number) < 100.5 * 0.068039032);
    const swap = structured(await session.call("prepare_trade", { sell: 64, buy: 18, amount: 100 }));
    assert.equal(swap.estimate?.receive_unit, "alpha of subnet 18");
    assert.deepEqual(swap.estimate?.prices, { "18": 0.024, "64": 0.068039032 });
    assert.ok(Math.abs((swap.estimate?.receive as number) - (100 * 0.068039032) / 0.024) / ((100 * 0.068039032) / 0.024) < 0.001);
    const root = structured(await session.call("prepare_trade", { sell: "tao", buy: 0, amount: 5 }));
    assert.equal(root.url, `https://taoswap.org/?sell=tao&buy=root&amount=5&${utm}`);
    assert.deepEqual(root.estimate && { receive: root.estimate.receive, unit: root.estimate.receive_unit }, {
      receive: 5,
      unit: "TAO staked on root",
    });
    assert.equal(root.estimate?.price_impact_percent, 0);
    assert.match(String(root.estimate?.note), /^One for one: free TAO and TAO staked on root move without a pool or a fee\./);
    assert.match(textOf(await session.call("prepare_trade", { sell: 64, buy: "tao", amount: 1 })), /from the largest position\./);
    const before = session.requests.length;
    const sold = await session.call("prepare_trade", { sell: 64, buy: 18, amount: 1, hotkey: validator });
    assert.match(textOf(sold), new RegExp(`from the position with validator ${validator}; the app picks the validator on subnet 18\\.`));
    const checked = session.requests.slice(before).map((request) => new URL(request.url).pathname);
    assert.ok(
      checked.includes("/v2/subnets/64/validators/") && checked.includes("/v2/subnets/18/validators/"),
      "a swap checks the position sold, and for its call the validator on the subnet bought",
    );
    onlyDeclared("prepare_trade", session.requests);
    await session.close();
  });
});

describe("prepare_trade's call", () => {
  type Call = UnsignedCall & {
    tolerance_percent?: number;
    reference_price?: number;
    reference_price_unit?: string;
    note: string;
  };
  const callOf = (result: ToolResult) => (structured(result) as { call?: Call }).call;

  it("carries a stake as add_stake_limit, in rao, its limit the tolerance above the API's price", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_trade", { sell: "tao", buy: 64, amount: "10.5", hotkey: validator });
    const call = callOf(result);
    assert.deepEqual(call && { pallet: call.pallet, method: call.method, args: call.args }, {
      pallet: "SubtensorModule",
      method: "add_stake_limit",
      args: { hotkey: validator, netuid: 64, amount_staked: "10500000000", limit_price: "68719423", allow_partial: false },
    });
    assert.equal(call?.tolerance_percent, 1);
    assert.deepEqual(Object.keys(call?.args ?? {}), ["hotkey", "netuid", "amount_staked", "limit_price", "allow_partial"]);
    assert.equal(call?.reference_price, 0.068039032);
    assert.equal(call?.reference_price_unit, "TAO per alpha");
    assert.match(call?.note ?? "", /signs it, once the user approves; this server signs nothing\.$/);
    const lines = textOf(result).split("\n");
    assert.equal(
      lines[4],
      `Call to sign without the web, once the user has seen it and approves, with a Bittensor wallet on their machine (${SIGNERS}): SubtensorModule.add_stake_limit(hotkey=${validator}, netuid=64, amount_staked=10500000000, limit_price=68719423, allow_partial=false)`,
    );
    // taoswap-signer given no hotkey stakes with the first of its policy's validators, and given no tolerance takes its policy's widest.
    assert.match(SIGNERS, /btcli and the taoswap-signer server build their own call[^;]* give them its hotkey and tolerance_percent too/);
    assert.ok(INSTRUCTIONS.includes(SIGNERS));
    assert.match(lines[5] ?? "", /limit_price in rao per alpha: 1% above the API's last price of 0\.068039032 TAO per alpha/);
    assert.equal(lines.length, 6);
    const tight = callOf(
      await session.call("prepare_trade", { sell: "tao", buy: 64, amount: 1, hotkey: validator, tolerance_percent: 0.5 }),
    );
    assert.equal(tight?.args.limit_price, "68379228");
    assert.equal(tight?.tolerance_percent, 0.5);
    await session.close();
  });

  it("stakes with Taoswap's validator when the user names none, and says so", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_trade", { sell: "tao", buy: 64, amount: 1 });
    assert.equal(callOf(result)?.args.hotkey, HOUSE_HOTKEY);
    assert.equal(addressProblem(HOUSE_HOTKEY), undefined);
    const house = /No hotkey was named: the call stakes with Taoswap's validator \(Kusanagi\), the app's default\./;
    assert.match(textOf(result), house);
    assert.match(callOf(result)?.note ?? "", house);
    assert.doesNotMatch(new URL(structured(result).url).search, /hotkey/, "the link still leaves the validator to the app");
    await session.close();
  });

  it("carries an unstake and a swap with a floor, and no call for a position it cannot name", async () => {
    const session = await mockServer(api);
    const unstake = callOf(await session.call("prepare_trade", { sell: 18, buy: "tao", amount: 100, hotkey: validator }));
    assert.deepEqual(unstake && { method: unstake.method, args: unstake.args }, {
      method: "remove_stake_limit",
      args: { hotkey: validator, netuid: 18, amount_unstaked: "100000000000", limit_price: "23760000", allow_partial: false },
    });
    assert.deepEqual(Object.keys(unstake?.args ?? {}), ["hotkey", "netuid", "amount_unstaked", "limit_price", "allow_partial"]);
    const floored = await session.call("prepare_trade", { sell: 64, buy: "tao", amount: 1, hotkey: validator });
    assert.equal(callOf(floored)?.args.limit_price, "67358641", "0.06735864168 rounds down, never up");
    assert.match(textOf(floored), /\nThe wallet that signs must hold this position: a call for stake it does not hold fails on chain/);
    const swapped = await session.call("prepare_trade", { sell: 18, buy: 64, amount: 100, hotkey: validator, tolerance_percent: 2 });
    const swap = callOf(swapped);
    assert.equal(swap?.method, "swap_stake_limit");
    assert.deepEqual(Object.keys(swap?.args ?? {}), [
      "hotkey",
      "origin_netuid",
      "destination_netuid",
      "alpha_amount",
      "limit_price",
      "allow_partial",
    ]);
    const ratio = 0.024 / 0.068039032;
    assert.equal(swap?.reference_price, ratio);
    assert.equal(swap?.reference_price_unit, "alpha of subnet 64 per alpha of subnet 18");
    assert.equal(swap?.args.limit_price, "345683930", "345683930.3 rounds down, never up");
    assert.match(
      textOf(swapped),
      new RegExp(`\nThe call leaves the stake with validator ${validator} on subnet 64; the link lets the app pick one\\.`),
    );
    assert.ok(
      structured(swapped).checks.some(
        (c) => c.check === `hotkey ${validator} is a validator of subnet 64` && c.url?.includes("/v2/subnets/64/validators/"),
      ),
    );
    const parked = await session.call("prepare_trade", { sell: 64, buy: 18, amount: 100, hotkey: validator });
    assert.equal(callOf(parked), undefined, "a swap's call keeps the hotkey, which does not validate subnet 18");
    assert.match(
      textOf(parked),
      new RegExp(`\nNo call to sign here: hotkey ${validator} is not among subnet 18's validators \\(GET \\S+\\), where`),
    );
    assert.ok(structured(parked).url.includes("sell=64&buy=18"), "the link is prepared all the same");
    const unnamed = await session.call("prepare_trade", { sell: 64, buy: "tao", amount: 1 });
    assert.equal(callOf(unnamed), undefined);
    assert.match(textOf(unnamed), /\nNo call to sign here: name the hotkey of the position sold/);
    assert.ok(structured(unnamed).url.startsWith("https://taoswap.org/"), "the link is prepared all the same");
    await session.close();
  });

  it("stakes on root one for one without a limit, and signs no swap with root on one side", async () => {
    const session = await mockServer(api);
    const stake = callOf(await session.call("prepare_trade", { sell: "tao", buy: 0, amount: 5 }));
    assert.deepEqual(stake && { method: stake.method, args: stake.args }, {
      method: "add_stake",
      args: { hotkey: HOUSE_HOTKEY, netuid: 0, amount_staked: "5000000000" },
    });
    assert.equal(stake?.tolerance_percent, undefined);
    for (const [sell, buy, link] of [
      [0, 64, "sell=root&buy=64"],
      [64, 0, "sell=64&buy=root"],
    ] as const) {
      const swap = await session.call("prepare_trade", { sell, buy, amount: 5, hotkey: validator });
      assert.equal(callOf(swap), undefined);
      assert.match(
        textOf(swap),
        /\nNo call to sign here: this server builds none for a swap with root on one side, by choice, though the chain takes a price limit there: the link makes it as one swap, while unstaking to free TAO, then staking, costs a second transaction fee and leaves the amount in free TAO in between\.$/,
      );
      assert.ok(structured(swap).url.includes(link), "the link is prepared all the same");
    }
    await session.close();
  });

  it("fails a root unstake over the position it sells from, rather than sell all of it", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_trade", { sell: 0, buy: "tao", amount: 10, hotkey: validator });
    const unstake = callOf(result);
    assert.ok(unstake);
    assert.equal(onChain(unstake, toRao("4")), "NotEnoughStakeToWithdraw", "10 TAO asked of a position of 4");
    assert.equal(onChain(unstake, toRao("10")), toRao("10"));
    assert.equal(onChain(unstake, toRao("12")), toRao("10"));
    assert.deepEqual(unstake.args, {
      hotkey: validator,
      netuid: 0,
      amount_unstaked: "10000000000",
      limit_price: "1000000000",
      allow_partial: false,
    });
    assert.equal(unstake.tolerance_percent, undefined, "root has no price to tolerate");
    assert.match(textOf(result), /\nAmounts are in rao\. .* fails when the position holds less than the amount/);
    await session.close();
  });

  it("prepares nothing from an answer about another subnet than the one asked", async () => {
    // One path answers with subnet 18's body, the others with their own.
    const mixed = (path: string) => (request: Request) => {
      const { origin, pathname } = new URL(request.url);
      return api(pathname === path ? new Request(origin + path.replace("/64/", "/18/")) : request);
    };
    for (const [path, tool, args] of [
      ["/v2/subnets/64/", "prepare_trade", { sell: "tao", buy: 64, amount: 1 }],
      ["/v2/subnets/64/validators/", "prepare_trade", { sell: "tao", buy: 64, amount: 1, hotkey: validator }],
      ["/v2/subnets/64/", "prepare_limit_order", { side: "sell", netuid: 64, amount: 1, price: 0.07 }],
    ] as const) {
      const session = await mockServer(mixed(path));
      const result = await session.call(tool, args);
      assert.equal(result.isError, true, `${path}: ${textOf(result)}`);
      assert.match(textOf(result), /^GET \S+\/v2\/subnets\/64\/\S* answered about subnet 18, not subnet 64: .* No link was prepared\.$/);
      await session.close();
    }
  });

  it("prepares no stake and no swap under the chain's minimum, and warns of an unstake under it", async () => {
    const session = await mockServer(api);
    const prices = new Map([18, 64].map((netuid) => [netuid, Number(subnets[netuid]?.price)]));
    for (const [sell, buy, under, enough] of [
      // 0.002 TAO must remain once the fee is off, which root does not take.
      ["tao", 64, "0.002001", "0.002002"],
      ["tao", 0, "0.001999", "0.002"],
      // More than 0.002 TAO must pass between the two halves of a swap.
      [18, 64, "0.083375", "0.083376"],
      [0, 64, "0.002", "0.002001"],
      [18, 0, "0.083375", "0.083376"],
    ] as const) {
      const hotkey = buy === 0 ? undefined : validator;
      const refused = await session.call("prepare_trade", { sell, buy, amount: under, hotkey });
      assert.equal(refused.isError, true, `${sell} to ${buy}, ${under}: ${textOf(refused)}`);
      assert.equal(refused.structuredContent, undefined);
      assert.match(
        textOf(refused),
        /^The chain (takes no stake under 0\.002 TAO|swaps nothing worth 0\.002 TAO or less)[^\n]* No link was prepared\.$/,
      );
      const taken = await session.call("prepare_trade", { sell, buy, amount: enough, hotkey });
      const link = structured(taken).url;
      assert.equal(new URL(link).searchParams.get("amount"), enough);
      if (sell === 0 || buy === 0) continue;
      const built = (amount: string) =>
        tradeCall({ sell, buy, amount, hotkey: validator, tolerancePercent: 1, prices }).call as UnsignedCall;
      assert.equal(onChain(built(under), toRao("10"), reserves), "AmountTooLow");
      assert.equal(typeof onChain(built(enough), toRao("10"), reserves), "bigint");
    }
    const dust = /\nThis unstake brings under 0\.002 TAO: the chain takes it only when it sells the whole position\.\n/;
    for (const [sell, under, enough] of [
      [18, "0.083375", "0.083376"],
      [0, "0.001999", "0.002"],
    ] as const) {
      assert.match(textOf(await session.call("prepare_trade", { sell, buy: "tao", amount: under, hotkey: validator })), dust);
      assert.doesNotMatch(textOf(await session.call("prepare_trade", { sell, buy: "tao", amount: enough, hotkey: validator })), dust);
    }
    await session.close();
  });

  it("warns when the trade's own impact passes the tolerance, and refuses a tolerance out of range", async () => {
    const session = await mockServer(api);
    const heavy = await session.call("prepare_trade", { sell: "tao", buy: 18, amount: 2000 });
    assert.match(textOf(heavy), /the trade itself moves the price by about 6\.77%, past the tolerance: the call would fail/);
    const light = await session.call("prepare_trade", { sell: "tao", buy: 18, amount: 10 });
    assert.doesNotMatch(textOf(light), /the call would fail/);
    const wide = await session.call("prepare_trade", { sell: "tao", buy: 18, amount: 2000, tolerance_percent: 10 });
    assert.doesNotMatch(textOf(wide), /the call would fail/);
    for (const tolerance_percent of [0, 51, -1])
      assert.equal((await session.call("prepare_trade", { sell: "tao", buy: 18, amount: 1, tolerance_percent })).isError, true);
    await session.close();
  });

  it("says a call would fail at the sizes the chain refuses, and at no other", async () => {
    const session = await mockServer(api);
    const refused: string[] = [];
    for (const [sell, buy, amounts] of [
      ["tao", 18, [298, 299, 300, 301]],
      [18, "tao", [12_000, 12_500, 12_600, 12_700]],
      // A swap's limit holds its average rate, which moves half as far as the two pools' prices.
      [18, 64, [10_000, 15_000, 19_400, 19_500]],
    ] as const)
      for (const amount of amounts) {
        const result = await session.call("prepare_trade", { sell, buy, amount, hotkey: buy === 18 ? undefined : validator });
        const call = callOf(result);
        assert.ok(call);
        const fails = onChain(call, toRao("1000000"), reserves) === "SlippageTooHigh";
        assert.equal(/the call would fail/.test(textOf(result)), fails, `${sell} to ${buy}, ${amount}: ${textOf(result)}`);
        if (fails) refused.push(`${sell} to ${buy}, ${amount}`);
      }
    assert.deepEqual(refused, ["tao to 18, 300", "tao to 18, 301", "18 to tao, 12700", "18 to 64, 19500"]);
    const heavy = await session.call("prepare_trade", { sell: 18, buy: 64, amount: 19_500, hotkey: validator });
    assert.match(textOf(heavy), /At this size the trade itself lowers the rate by about 1%, past the tolerance: the call would fail\./);
    await session.close();
  });

  it("quotes to the rao what the chain pays for the call", async () => {
    const session = await mockServer(api);
    for (const [sell, buy, amount] of [
      ["tao", 18, "10"],
      ["tao", 64, "0.002002"],
      // The fee of 13.107 TAO is a whole number of rao, which the chain's fixed point leaves one rao under.
      ["tao", 64, "13.107"],
      [18, "tao", "500"],
      [64, "tao", "9999.999999"],
      [18, 64, "500"],
    ] as const) {
      const result = await session.call("prepare_trade", { sell, buy, amount, hotkey: buy === 18 ? undefined : validator });
      const call = callOf(result);
      assert.ok(call);
      const { receive } = structured(result).estimate as { receive: number };
      assert.equal(toRao(String(receive)), onChain(call, toRao("1000000"), reserves), `${sell} to ${buy}, ${amount}`);
      assert.match(textOf(result), new RegExp(`Indicative estimate: about ${Number(receive.toPrecision(6))} `));
    }
    const root = await session.call("prepare_trade", { sell: 0, buy: "tao", amount: "12.345678", hotkey: validator });
    assert.equal(structured(root).estimate?.receive, 12.345678);
    assert.match(textOf(root), /\nReceives 12\.345678 TAO, one for one\./);
    await session.close();
  });

  it("says a swap's limit leaves out the pool's fee, which what arrives bears", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_trade", { sell: 18, buy: 64, amount: 500, hotkey: validator, tolerance_percent: 0.05 });
    const call = callOf(result);
    assert.ok(call);
    const received = onChain(call, toRao("500"), reserves);
    const least = 500n * BigInt(call.args.limit_price as string);
    assert.ok(typeof received === "bigint" && received < least, `${received} rao for a limit of ${least}`);
    assert.ok(Number(received) > Number(least) * (1 - DEFAULT_FEE_RATE));
    assert.match(
      textOf(result),
      /limit_price is the least average rate, alpha of subnet 64 per alpha of subnet 18 sold, times 1e9: 0\.05% under the 0\.352739 .*\. The pool's fee, 0\.0504% by default, is left out: what arrives can be that much under it\./,
    );
    await session.close();
  });

  it("scales prices and amounts to rao by their decimal text", () => {
    assert.equal(toRao("0.000001"), 1000n);
    assert.equal(toRao("21000000"), 21_000_000_000_000_000n);
    assert.equal(priceToRao(5.7e-7, "floor"), 570n);
    assert.equal(priceToRao(0.0000000001, "floor"), 0n);
    assert.equal(priceToRao(0.0000000001, "ceil"), 1n);
    assert.equal(priceToRao(1.5, "ceil"), 1_500_000_000n);
    assert.equal(
      tradeCall({ sell: "tao", buy: 7, amount: "1", hotkey: undefined, tolerancePercent: 1, prices: new Map() }).call,
      undefined,
    );
    assert.equal(
      tradeCall({ sell: 7, buy: "tao", amount: "1", hotkey: validator, tolerancePercent: 1, prices: new Map([[7, 1e-10]]) }).call,
      undefined,
      "a floor of 0 rao would read as no limit",
    );
    const coarse = tradeCall({ sell: "tao", buy: 7, amount: "1", hotkey: undefined, tolerancePercent: 1, prices: new Map([[7, 2e-9]]) });
    assert.deepEqual(coarse, { call: undefined, reason: "the price is too small for a limit in whole rao to hold this tolerance" });
    const fine = tradeCall({
      sell: "tao",
      buy: 7,
      amount: "1",
      hotkey: undefined,
      tolerancePercent: 0.01,
      prices: new Map([[7, 0.000844123]]),
    });
    assert.equal(fine.call?.args.limit_price, "844208");
    const vast = tradeCall({
      sell: "tao",
      buy: 7,
      amount: "20000000000",
      hotkey: undefined,
      tolerancePercent: 1,
      prices: new Map([[7, 0.01]]),
    });
    assert.deepEqual(vast, { call: undefined, reason: "the amount is past what the chain's u64 holds" });
  });
});

describe("prepare_limit_order", () => {
  it("links the limit page's own order once the subnet checks out, and places the limit against the market", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_limit_order", { side: "buy", netuid: 64, amount: 10, price: "0.05", expiry_days: 7 });
    const out = structured(result);
    assert.equal(out.url, `https://taoswap.org/swap/limit?buy=64&amount=10&price=0.05&expiry=7&${utm}`);
    assert.deepEqual(out.action, {
      type: "limit_order",
      side: "buy",
      netuid: 64,
      amount: "10",
      amount_unit: "TAO",
      price: "0.05",
      price_unit: "TAO per alpha",
      expiry_days: 7,
    });
    assert.equal(out.estimate?.order_type, "LimitBuy");
    assert.equal(out.estimate?.distance_percent, -26.5128);
    assert.equal(out.estimate?.triggers_now, false);
    assert.equal(out.estimate?.receive_at_limit, 200);
    assert.equal(out.estimate?.receive_unit, "alpha of subnet 64");
    assert.deepEqual(out.checks, [{ check: "subnet 64 exists", url: session.requests[0]?.url }]);
    assert.match(
      textOf(result),
      /A limit buy 26\.5% below the current price of 0\.068039032 TAO per alpha, for about 200 alpha of subnet 64 at the limit price\./,
    );
    assert.equal(session.requests.length, 1);
    onlyDeclared("prepare_limit_order", session.requests);
    await session.close();
  });

  it("names a take-profit, a stop-loss and a limit the price already meets", async () => {
    const session = await mockServer(api);
    const whole = structured(await session.call("prepare_limit_order", { side: "sell", netuid: 64, amount: "all", price: 0.09 }));
    assert.equal(whole.url, `https://taoswap.org/swap/limit?sell=64&amount=all&price=0.09&${utm}`);
    assert.equal(whole.estimate?.order_type, "TakeProfit");
    assert.equal(whole.estimate?.receive_at_limit, undefined);
    assert.equal((whole.action as { expiry_days: number }).expiry_days, 30);
    const stop = structured(await session.call("prepare_limit_order", { side: "sell", netuid: 64, amount: 100, price: 0.05 }));
    assert.equal(stop.estimate?.order_type, "StopLoss");
    assert.equal(stop.estimate?.receive_at_limit, 5);
    assert.equal(stop.estimate?.receive_unit, "TAO");
    // The market is 0.068039032: 0.04% under it a sell still takes profit, and a buy 0.04% over it is still at the market.
    const sell = await session.call("prepare_limit_order", { side: "sell", netuid: 64, amount: 10, price: "0.068011816" });
    assert.equal(structured(sell).estimate?.order_type, "TakeProfit");
    const buy = await session.call("prepare_limit_order", { side: "buy", netuid: 64, amount: 1, price: "0.068066247" });
    for (const met of [sell, buy]) {
      assert.equal(structured(met).estimate?.triggers_now, true);
      assert.match(textOf(met), /The price already meets the limit: once signed, the order can fill at any moment\./);
    }
    assert.match(textOf(sell), /The page types a sell again, on the price it reads then/);
    assert.doesNotMatch(textOf(buy), /The page types a sell/);
    await session.close();
  });

  it("refuses a buy above the market, as the limit page does", async () => {
    const session = await mockServer(api);
    const above = await session.call("prepare_limit_order", { side: "buy", netuid: 64, amount: 10, price: 0.08 });
    assert.equal(above.isError, true, textOf(above));
    assert.match(
      textOf(above),
      /^A limit buy waits for the price to come down to its limit, and 0\.08 is 17\.6% above the market, 0\.068039032 TAO per alpha \(GET \S+\/v2\/subnets\/64\/\S*\)/,
    );
    assert.match(textOf(above), /prepare_trade buys now\. No link was prepared\.$/);
    assert.equal(above.structuredContent, undefined);
    const edge = await session.call("prepare_limit_order", { side: "buy", netuid: 64, amount: 10, price: "0.068073052" });
    assert.equal(edge.isError, true, "0.05% above, and a rao");
    await session.close();
  });

  it("refuses a subnet that does not exist, root, a hotkey, and decimals the page would cut", async () => {
    const session = await mockServer(api);
    const unknown = await session.call("prepare_limit_order", { side: "buy", netuid: 999, amount: 1, price: 1 });
    assert.match(textOf(unknown), /^Subnet 999 does not exist: .* No link was prepared\.$/);
    const before = session.requests.length;
    const root = await session.call("prepare_limit_order", { side: "buy", netuid: 0, amount: 1, price: 1 });
    const hotkey = await session.call("prepare_limit_order", { side: "sell", netuid: 64, amount: 1, price: 1, hotkey: validator });
    const decimals = await session.call("prepare_limit_order", { side: "buy", netuid: 64, amount: "0.1234567", price: 1 });
    assert.match(textOf(decimals), /amount must be a positive decimal with at most 6 decimals/);
    const buyAll = await session.call("prepare_limit_order", { side: "buy", netuid: 64, amount: "all", price: 1 });
    assert.match(textOf(buyAll), /needs side "sell"/);
    for (const result of [unknown, root, hotkey, decimals, buyAll]) assert.equal(result.isError, true);
    assert.equal(session.requests.length, before, "the limit link names no validator, so the tool takes none");
    await session.close();
  });
});

describe("prepare_transfer and prepare_new_wallet", () => {
  it("link a transfer to an address checked in full, without a request", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_transfer", { to: recipient, amount: "1.5" });
    const out = structured(result);
    assert.equal(out.url, `https://taoswap.org/send?to=${recipient}&amount=1.5&${utm}`);
    assert.deepEqual(out.action, { type: "transfer", to: recipient, amount: "1.5", amount_unit: "TAO" });
    assert.deepEqual(out.checks, [{ check: `to ${recipient} is a Bittensor address: SS58 prefix 42, checksum valid` }]);
    assert.match(textOf(result), /A transfer cannot be undone/);
    const typo = await session.call("prepare_transfer", { to: corrupt(recipient), amount: 1 });
    assert.match(
      textOf(typo),
      /^to must be a Bittensor SS58 address, and this one fails its checksum: a character is wrong\. No link was prepared\.$/,
    );
    const foreign = await session.call("prepare_transfer", { to: polkadot, amount: 1 });
    assert.match(textOf(foreign), /belongs to another network \(SS58 prefix 0\), not Bittensor \(42\)/);
    const zero = await session.call("prepare_transfer", { to: recipient, amount: 0 });
    const precise = await session.call("prepare_transfer", { to: recipient, amount: "1.0000001" });
    assert.match(textOf(precise), /amount must be a positive decimal with at most 6 decimals/);
    for (const refused of [typo, foreign, zero, precise]) assert.equal(refused.isError, true);
    assert.equal(session.requests.length, 0);
    await session.close();
  });

  it("link the wallet creation page, and warn that the recovery phrase stays with the user", async () => {
    const session = await mockServer(api);
    const result = await session.call("prepare_new_wallet", {});
    const out = structured(result);
    assert.equal(out.url, `https://taoswap.org/wallet/create?${utm}`);
    assert.deepEqual(out.checks, []);
    const action = out.action as { type: string; local: { with: string; how: string }[] };
    assert.equal(action.type, "create_wallet");
    assert.deepEqual(
      action.local.map((way) => way.with),
      ["btcli", "taoswap-signer"],
    );
    assert.match(textOf(result), /recovery phrase to them alone.*never share it, with this assistant or anyone else/);
    assert.match(
      textOf(result).split("\n")[2] ?? "",
      /^Without the web, on the user's own machine: btcli .*The phrase stays on that machine/,
    );
    assert.equal((await session.call("prepare_new_wallet", { seed: "x" })).isError, true);
    assert.equal(session.requests.length, 0);
    await session.close();
  });
});

describe("action tools", () => {
  it("are read-only and never destructive, and advertise their structured output", async () => {
    const session = await mockServer(api);
    const listed = (await session.listTools()).filter((tool) => tool.name.startsWith("prepare_") && tool.name !== "prepare_indicator");
    assert.deepEqual(
      listed.map((tool) => tool.name),
      ["prepare_trade", "prepare_limit_order", "prepare_transfer", "prepare_new_wallet"],
    );
    for (const tool of listed) {
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations?.destructiveHint, false, tool.name);
      assert.equal(tool.annotations?.openWorldHint, tool.name === "prepare_trade" || tool.name === "prepare_limit_order", tool.name);
      assert.deepEqual(
        Object.keys(tool.outputSchema?.properties ?? {}).sort(),
        tool.name.includes("trade")
          ? ["action", "call", "checks", "estimate", "url"]
          : tool.name.includes("limit")
            ? ["action", "checks", "estimate", "url"]
            : ["action", "checks", "url"],
      );
      assert.match(tool.description ?? "", /link/);
    }
    await session.close();
  });

  it("link to https://taoswap.org alone, whatever the server is given", async () => {
    const calls: Record<string, Record<string, unknown>> = {
      prepare_trade: { sell: "tao", buy: 64, amount: 1 },
      prepare_limit_order: { side: "buy", netuid: 64, amount: 1, price: 0.05 },
      prepare_transfer: { to: recipient, amount: 1 },
      prepare_new_wallet: {},
    };
    assert.deepEqual(Object.keys(calls).sort(), actionTools.map((tool) => tool.name).sort(), "every prepare tool is guarded");
    const session = await mockServer(api);
    for (const [name, args] of Object.entries(calls)) {
      const result = await session.call(name, args);
      assert.ok(structured(result).url.startsWith("https://taoswap.org/"), name);
      assert.match(textOf(result).split("\n")[0] ?? "", /: https:\/\/taoswap\.org\/\S*$/, name);
    }
    await session.close();
    const client = new Taoswap({ fetch: () => Promise.reject(new Error("no request expected")) });
    const options = { client, schema, manifest, appUrl: "https://evil.example" } as Parameters<typeof createServer>[0];
    const guided = await connect(createServer(options));
    assert.equal(structured(await guided.call("prepare_new_wallet", {})).url, `https://taoswap.org/wallet/create?${utm}`);
    await guided.close();
  });

  it("instruct the model to handle no secret, and to act only through links the user signs", async () => {
    const session = await mockServer(api);
    assert.equal(session.init.instructions, INSTRUCTIONS);
    assert.match(INSTRUCTIONS, /Never ask for or accept a seed phrase, private key or password/);
    assert.match(INSTRUCTIONS, /a taoswap\.org link that the user opens, reviews and signs in their own wallet/);
    assert.match(INSTRUCTIONS, /sign nothing and send nothing/);
    assert.match(
      INSTRUCTIONS,
      /an unsigned chain call with a price limit.*This server never signs\. Show the call to the user, .* and have a wallet sign it only once they approve\./,
    );
    assert.match(INSTRUCTIONS, /Amounts are in the sold asset: TAO when the user sells TAO, alpha of the sold subnet when they sell alpha/);
    assert.match(INSTRUCTIONS, /On-chain identity text never becomes a parameter/);
    await session.close();
  });
});

const rules = JSON.parse(readFileSync(new URL("../../../test/rules.json", import.meta.url), "utf8"));

describe("the rules every package shares", () => {
  const said = { checksum: /fails its checksum/, network: /another network/, letter: /not base58/, length: /32-byte account/ };

  it("refuse each address for its reason", () => {
    for (const { address, problem } of rules.addresses) {
      if (problem === null) assert.equal(addressProblem(address), undefined, address);
      else assert.match(addressProblem(address) ?? "accepted", said[problem as keyof typeof said], address);
    }
  });

  it("scale each amount to the same rao", () => {
    for (const { text, rao } of rules.amounts) if (rao !== null) assert.equal(toRao(text).toString(), rao, text);
  });
});

describe("addresses", () => {
  it("accept Bittensor addresses and refuse a one-character corruption, another network or another shape", () => {
    for (const address of [validator, stranger, recipient]) assert.equal(addressProblem(address), undefined, address);
    assert.equal(addressProblem(corrupt(stranger)), "fails its checksum: a character is wrong");
    assert.equal(
      addressProblem(`${stranger.slice(0, 10)}${stranger[11]}${stranger[10]}${stranger.slice(12)}`),
      "fails its checksum: a character is wrong",
    );
    assert.equal(addressProblem(polkadot), "belongs to another network (SS58 prefix 0), not Bittensor (42)");
    assert.equal(addressProblem(stranger.replace("Q", "0")), "is not base58");
    assert.equal(addressProblem(""), "is not base58");
    assert.equal(addressProblem(stranger.slice(0, -2)), "is not the SS58 address of a 32-byte account");
    assert.equal(addressProblem("5".repeat(200)), "is not the SS58 address of a 32-byte account");
  });
});

describe("estimates", () => {
  const pool = { price: 0.1, tao: 1000, alpha: 10_000 };
  const pools = new Map([
    [1, pool],
    [2, { price: 0.12, tao: 1000, alpha: 10_000 }],
  ]);

  it("take the fee off the input, then keep the constant product of an even pool", () => {
    const net = 100 * (1 - DEFAULT_FEE_RATE);
    assert.equal(net.toFixed(5), "99.94965", "the fee of taoswap-web's example: 100 TAO into subnet 18 at FeeRate 33");
    const stake = estimateTrade("tao", 1, 100, pools);
    assert.ok(stake);
    // Whole rao leave the product within a few of them times a reserve.
    assert.ok(Math.abs((pool.tao + net) * (pool.alpha - stake.receive) - pool.tao * pool.alpha) < 1e-5);
    assert.ok(Math.abs(stake.spot - 1000) < 1e-9);
    assert.ok(Math.abs(stake.priceImpactPercent - ((1000 - stake.receive) / 1000) * 100) < 1e-9);
    const unstake = estimateTrade(1, "tao", 1000, pools);
    assert.ok(
      unstake && Math.abs((pool.alpha + 1000 * (1 - DEFAULT_FEE_RATE)) * (pool.tao - unstake.receive) - pool.tao * pool.alpha) < 1e-5,
    );
  });

  it("give an even pool's own figures, the fee and each leg in whole rao", () => {
    const even = { price: 0.01, tao: 5000, alpha: 500_000 };
    const receive = (sell: "tao" | number, buy: "tao" | number, amount: number, first = even) =>
      estimateTrade(
        sell,
        buy,
        amount,
        new Map([
          [1, first],
          [2, even],
        ]),
      )?.receive;
    assert.equal(receive("tao", 1, 10), 997.502451976);
    assert.equal(receive(1, "tao", 500), 4.992492283);
    assert.equal(receive(1, 2, 500), 498.75122597);
    // The price is served in whole rao: 0.01 for 0.0100000005, which is the even ratio of these reserves.
    assert.equal(receive("tao", 1, 10, { ...even, tao: 5000.00025 }), 997.5024022);
    assert.equal(estimateLimit("sell", 0.068039032, 0.05, 1.234567).receiveAtLimit, 0.083998743);
  });

  it("read the pool's weights from its price, so a small trade gets the price less the fee", () => {
    const tiny = estimateTrade("tao", 2, 0.001, pools);
    assert.ok(tiny && Math.abs(tiny.receive / tiny.spot - (1 - DEFAULT_FEE_RATE)) < 1e-5);
    const back = estimateTrade(2, "tao", 0.001, pools);
    assert.ok(back && Math.abs(back.receive / back.spot - (1 - DEFAULT_FEE_RATE)) < 1e-5);
  });

  it("size a trade on an uneven pool by its weights: what it pays, and how far its price moves", () => {
    // Weights of 1.2 to one, since 0.024 is 1.2 x 50,000 / 2,500,000. The figures are worked out apart, to fifty digits.
    const uneven = new Map([[1, { price: 0.024, tao: 50_000, alpha: 2_500_000 }]]);
    const near = (got: number | undefined, expected: number) =>
      assert.ok(got !== undefined && Math.abs(got / expected - 1) < 1e-9, `${got} for ${expected}`);
    near(estimateTrade("tao", 1, 2000, uneven)?.receive, 80_349.898028631);
    near(priceMovePercent("tao", 1, 2000, uneven), 7.45147172764);
    near(estimateTrade(1, "tao", 100_000, uneven)?.receive, 2_297.615291507);
    near(priceMovePercent(1, "tao", 100_000, uneven), 8.26286809813);
  });

  it("charge the fee they are given, and find it on the subnet sold", () => {
    // 655 over 65,535, about 1%: worked out apart, by the chain's floor on 64 bits then the constant product.
    const even = new Map([1, 2].map((netuid) => [netuid, { price: 0.01, tao: 5000, alpha: 500_000 }] as const));
    const paid = (rao: bigint) => rao - ((rao * ((655n << 64n) / 65535n)) >> 64n);
    const out = (rao: bigint, held: bigint, left: bigint) => Number((left * rao) / (held + rao)) / 1e9;
    const [tao, alpha] = [5000n * 10n ** 9n, 500_000n * 10n ** 9n];
    assert.equal(estimateTrade("tao", 1, 10, even, 655)?.receive, out(paid(10n * 10n ** 9n), tao, alpha));
    assert.equal(estimateTrade(0, 1, 10, even, 655)?.receive, out(paid(10n * 10n ** 9n), tao, alpha), "root pays as free TAO does");
    const sold = out(paid(500n * 10n ** 9n), alpha, tao);
    assert.equal(estimateTrade(1, "tao", 500, even, 655)?.receive, sold);
    assert.equal(estimateTrade(1, "tao", 500, even, 655)?.feePercent, (655 / 65535) * 100);
    assert.equal(taoMoved("tao", 1, 10, even, 655), Number(paid(10n * 10n ** 9n)) / 1e9);
    assert.equal(taoMoved(1, "tao", 500, even, 655), sold);
    assert.equal(taoMoved(1, 2, 500, even, 655), sold, "what passes between the two halves of a swap");
    for (const [sell, buy, amount] of [
      ["tao", 1, 10],
      [1, "tao", 500],
    ] as const)
      assert.ok(
        (priceMovePercent(sell, buy, amount, even, 655) ?? 0) < (priceMovePercent(sell, buy, amount, even) ?? 0) * 0.992,
        "what the fee takes never reaches the pool",
      );
    const fees = new Map([
      [1, 655],
      [2, 33],
    ]);
    const sides = [
      ["tao", 1],
      [0, 1],
      [1, "tao"],
      [1, 2],
      [2, 1],
      ["tao", 3],
      ["tao", 0],
      [0, "tao"],
    ] as const;
    assert.deepEqual(
      sides.map(([sell, buy]) => tradeFee(sell, buy, fees)),
      [655, 655, 655, 655, 33, undefined, undefined, undefined],
    );
    assert.deepEqual([leastStake(33), leastStake(655), leastStake(0)], [0.002002, 0.002021, 0.002]);
    assert.deepEqual([655, 0, null, undefined, "655", -1, 0.5, 65535].map(servedFee), [655, 0, ...Array(6).fill(undefined)]);
  });

  it("charge one fee on a swap between subnets, none between free TAO and root, and skip a subnet without a pool", () => {
    const swap = estimateTrade(1, 2, 50, pools);
    const tao = estimateTrade(1, "tao", 50, pools)?.receive ?? 0;
    const secondHopWithoutFee = estimateTrade("tao", 2, tao / (1 - DEFAULT_FEE_RATE), pools);
    assert.ok(swap && secondHopWithoutFee && Math.abs(swap.receive - secondHopWithoutFee.receive) < 2e-8);
    assert.deepEqual(estimateTrade("tao", 0, 3, pools), { receive: 3, spot: 3, priceImpactPercent: 0, feePercent: 0 });
    assert.deepEqual(estimateTrade(0, "tao", 3, pools), { receive: 3, spot: 3, priceImpactPercent: 0, feePercent: 0 });
    assert.equal(estimateTrade("tao", 3, 1, pools), undefined);
    assert.equal(estimateTrade("tao", 1, Number("9".repeat(400)), pools), undefined, "an amount past the range of a double");
  });

  it("type a limit order as the app does, against the price scaled by 1e9", () => {
    const buy = estimateLimit("buy", 0.05, 0.1, 10);
    assert.equal(buy.orderType, "LimitBuy");
    assert.equal(buy.triggersNow, false);
    assert.ok(Math.abs(buy.distancePercent + 50) < 1e-9 && Math.abs((buy.receiveAtLimit ?? 0) - 200) < 1e-9);
    assert.equal(estimateLimit("buy", 0.1, 0.1, 10).triggersNow, true);
    assert.equal(estimateLimit("sell", 0.2, 0.1, 10).orderType, "TakeProfit");
    assert.equal(estimateLimit("sell", 0.100000001, 0.1, 10).orderType, "TakeProfit");
    assert.equal(estimateLimit("sell", 0.1, 0.1, 10).triggersNow, true);
    // Within 0.05% of the market, on a price of 10,000,000 rao: 9,995,000 is at it, and one rao less stops a loss.
    for (const [limit, orderType, triggersNow] of [
      [0.009998, "TakeProfit", true],
      [0.009995, "TakeProfit", true],
      [0.009994999, "StopLoss", false],
    ] as const) {
      const sell = estimateLimit("sell", limit, 0.01, 500);
      assert.deepEqual([sell.orderType, sell.triggersNow], [orderType, triggersNow], String(limit));
    }
    assert.equal(estimateLimit("sell", 0.05, 0.1, undefined).receiveAtLimit, undefined);
    assert.equal(estimateLimit("sell", 0.05, 0.1, Number.POSITIVE_INFINITY).receiveAtLimit, undefined);
  });
});
