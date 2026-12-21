import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { indexOperations, responseFields } from "../src/catalog.ts";
import { glossary, json, manifest, mockServer, schema, textOf } from "./helpers.ts";

const operations = indexOperations(schema, manifest);
const SELLER = "5GKH9FPPnWSUoeeTJp19wVtd84XqFW4pyK2ijV2GsFbhTrP1";
const OTHER = "5F47Kdb1NmcFVQkW5ZCdj7Ftk4F2YD1HqMc2WjpkUQYM3v54";

describe("the glossary copy", () => {
  it("gives each figure its page, definition and formula", () => {
    assert.ok(glossary.length > 100);
    for (const entry of glossary) {
      assert.match(entry.page, /^https:\/\/docs\.taoswap\.org\/glossary\/[a-z-]+\/#[\w-]+$/, entry.name);
      assert.ok(entry.definition.length > 10 && entry.formula.length > 0, entry.name);
    }
    assert.equal(new Set(glossary.map((entry) => entry.name)).size, glossary.length);
  });

  it("names only fields the API serves on a subnet", () => {
    const operation = operations.find((one) => one.path === "/v2/subnets/{netuid}/");
    assert.ok(operation);
    const served = new Set(responseFields(schema, operation).map((field) => field.path));
    const named = glossary
      .filter((entry) => entry.request === "https://api.taoswap.org/v2/subnets/")
      .flatMap((entry) => entry.fields ?? []);
    assert.ok(named.length > 40);
    // The list's envelope alone carries the two contexts.
    assert.deepEqual(
      named.filter((field) => !served.has(field) && !["dereg_context", "flow_context"].includes(field)),
      [],
    );
  });
});

describe("explain_metric", () => {
  const ask = async (args: Record<string, unknown>) => {
    const session = await mockServer(() => json({ netuid: 64, moving_price: 0.052742 }));
    const result = await session.call("explain_metric", args);
    await session.close();
    return { result, requests: session.requests };
  };

  it("says what a figure is, how it is computed and where it comes from, without a request", async () => {
    const { result, requests } = await ask({ metric: "Market cap" });
    assert.equal(requests.length, 0);
    const said = textOf(result);
    assert.match(said, /^Market Cap: /);
    assert.match(said, /\nFormula: /);
    assert.match(said, /- market_cap: In TAO\./);
    assert.match(said, /Page to cite: https:\/\/docs\.taoswap\.org\/glossary\/price\/#market-cap/);
    assert.equal((result.structuredContent as { metric: string }).metric, "Market Cap");
  });

  it("adds a subnet's values, from the operation it names", async () => {
    const { result, requests } = await ask({ metric: "moving_price", netuid: 64 });
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0]?.url ?? "").pathname, "/v2/subnets/64/");
    const answer = result.structuredContent as { netuid: number; values_url: string; fields: { name: string; value: unknown }[] };
    assert.equal(answer.netuid, 64);
    assert.equal(answer.values_url, requests[0]?.url);
    assert.deepEqual(
      answer.fields.map(({ name, value }) => [name, value]),
      [["moving_price", 0.052742]],
    );
    assert.match(textOf(result), /- moving_price: 0\.052742 \(In TAO per alpha\./);
  });

  it("knows a figure by the name taoswap.org's pages give it", async () => {
    const wanted: Record<string, string> = {
      FDV: "FDV",
      "Volume 24H": "Volume 24H",
      "Total Supply": "Supply",
      "Total Burned": "Burned",
      "TAO in pool": "In Pool (τ) / (α)",
      "Alpha in pool": "In Pool (τ) / (α)",
      "Move price +2%": "Depth ±2% / ±5%",
      depth: "Depth ±2% / ±5%",
      ADR: "ADR (Alpha Distribution Ratio)",
      "Root Proportion": "Root Proportion",
      Emissions: "Emission %",
      "Miner Burn": "Burn",
      "Deregistration risk": "Deregistration risk",
      "Top 10 share": "Top 10 %",
      Nakamoto: "Nakamoto coefficient",
      HHI: "HHI (concentration)",
      Holders: "Holders",
      Conviction: "Conviction",
      Gamma: "Gamma",
      "Price impact": "Price impact",
      "What is the slippage tolerance": "Slippage tolerance",
      "Circulating Supply": "circulating_supply",
      registered_at: "registered_at",
    };
    for (const [asked, name] of Object.entries(wanted)) {
      const { result } = await ask({ metric: asked });
      assert.equal(
        (result.structuredContent as { metric?: string } | undefined)?.metric,
        name,
        `${asked}: ${textOf(result).slice(0, 160)}`,
      );
    }
  });

  it("offers the closest figures for a name it does not know, and none of its own making", async () => {
    const { result } = await ask({ metric: "liquidity ratio definition" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^No figure is called "liquidity ratio definition"\. The closest: /);
    const { result: nothing } = await ask({ metric: "zzz" });
    assert.match(textOf(nothing), /The glossary covers: .*FDV; Market Cap; /);
  });

  it("says where to read a figure that is not a subnet's", async () => {
    const { result, requests } = await ask({ metric: "Dominance", netuid: 64 });
    assert.equal(requests.length, 0);
    assert.match(textOf(result), /No value here for one subnet/);
    assert.match(textOf(result), /\/v2\/validators\//);
  });
});

describe("explain_price_move", () => {
  const HOUR = 3600;
  const START = Date.parse("2026-12-18T12:00:00Z") / 1000;
  const candle = (hour: number, open: number, close: number, volume: number) => ({
    time: START + hour * HOUR,
    open,
    high: Math.max(open, close),
    low: Math.min(open, close),
    close,
    volume,
  });
  const candles = [
    candle(0, 0.055, 0.05501, 40),
    candle(1, 0.05501, 0.0531, 3200),
    candle(2, 0.0531, 0.05312, 20),
    candle(3, 0.05312, 0.0535, 740),
  ];
  const trade = (at: string, side: string, tao: number, coldkey: string, more: object = {}) => ({
    block: 1,
    timestamp: at,
    side,
    netuid: 64,
    coldkey,
    tao_rao: Math.round(tao * 1e9),
    counterparty_netuid: null,
    ...more,
  });
  const trades = [
    trade("2026-12-18T20:00:00+00:00", "sell", 900, OTHER),
    trade("2026-12-18T15:10:00+00:00", "buy", 700, SELLER, { counterparty_netuid: 12 }),
    trade("2026-12-18T13:23:48+00:00", "sell", 3162.2, SELLER),
    trade("2026-12-16T02:00:00+00:00", "sell", 800, OTHER),
  ];
  const api = (pages: object[][] = [trades]) => {
    let page = 0;
    return (request: Request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/subnet-price-history/") return json({ netuid: 64, resolution: "60", count: candles.length, results: candles });
      assert.equal(pathname, "/trades/");
      const results = pages[page++] ?? [];
      return json({ results, pagination: { next_before: pages[page] ? `9-${page}` : null } });
    };
  };
  // Past fifty hours, a window reads hourly candles.
  const WINDOW = { netuid: 64, from: "2026-12-16T12:00", to: "2026-12-18T16:00:00Z" };

  it("names the candle that moved, the trade that made it and its share, within the hours asked", async () => {
    const session = await mockServer(api());
    const result = await session.call("explain_price_move", WINDOW);
    assert.notEqual(result.isError, true, textOf(result));
    const [first, second] = session.requests.map((request) => new URL(request.url));
    assert.equal(first?.searchParams.get("from"), String(START - 48 * HOUR));
    assert.equal(first?.searchParams.get("resolution"), "60");
    assert.deepEqual(Object.fromEntries(second?.searchParams ?? []), {
      netuid: "64",
      success: "true",
      date_from: "2026-12-16",
      date_to: "2026-12-19",
      min_value_rao: "80000000000",
      page_size: "200",
    });
    const said = textOf(result);
    assert.match(said, /^Subnet 64, 2026-12-16 12:00 UTC to 2026-12-18 16:00 UTC: 0\.055 to 0\.0535 TAO per alpha, -2\.73%\./);
    assert.match(said, /- 2026-12-18 13:00 UTC: -3\.47% on 3,200 TAO\. Its largest sell is 3,162 TAO, 99% of that volume\./);
    assert.match(said, /2 trades of 80 TAO or more: 700 TAO bought, 3,162 TAO sold, 97% of the volume\./);
    assert.match(said, /buy of 700 TAO, swapped from subnet 12, 17\.5% of the volume/);
    assert.match(said, new RegExp(`Wallet ${SELLER}: 2 of these trades, 700 TAO bought and 3,162 TAO sold\\.`));
    assert.doesNotMatch(said, /900 TAO|800 TAO/, "the day's other hours stay out");
    assert.match(said, /never why/);
    const answer = result.structuredContent as { large_trades: { count: number; whole: boolean }; candles: { change_percent: number }[] };
    assert.deepEqual([answer.large_trades.count, answer.large_trades.whole], [2, true]);
    assert.ok((answer.candles[0]?.change_percent ?? 0) < -3);
    await session.close();
  });

  it("reads on until the window's start, and says so when it stops before it", async () => {
    const late = Array.from({ length: 3 }, () => [trade("2026-12-18T20:00:00+00:00", "sell", 900, OTHER)]);
    const whole = await mockServer(api([...late, trades]));
    const found = await whole.call("explain_price_move", WINDOW);
    assert.equal(whole.requests.length, 5);
    assert.match(textOf(found), /2 trades of 80 TAO or more/);
    await whole.close();
    const endless = await mockServer(api(Array.from({ length: 9 }, () => late[0] as object[])));
    const cut = await endless.call("explain_price_move", WINDOW);
    assert.equal(endless.requests.length, 6);
    assert.match(textOf(cut), /Only the newest 1000 of these days' trades were read/);
    await endless.close();
  });

  it("refuses a window it cannot read, without a request", async () => {
    const session = await mockServer(api());
    for (const [args, why] of [
      [{ netuid: 64, from: "2026-12-18", to: "2026-12-17" }, /from must come before to/],
      [{ netuid: 64, from: "2024-01-01", to: "2026-12-17" }, /200 days at most/],
      [{ netuid: 64, from: "last week" }, /from is an ISO date or instant, or UNIX seconds: got "last week"/],
    ] as const) {
      const result = await session.call("explain_price_move", args);
      assert.equal(result.isError, true);
      assert.match(textOf(result), why);
    }
    assert.equal(session.requests.length, 0);
    await session.close();
  });
});
