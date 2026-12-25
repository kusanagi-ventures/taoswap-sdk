import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { replay } from "../src/backtest.ts";
import type { Candle } from "../src/computed.ts";
import { DEFAULT_FEE, feeRate } from "../src/estimate.ts";
import { type Formula, parseFormula } from "../src/formula.ts";
import { json, mockServer, textOf } from "./helpers.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/formula.json", import.meta.url), "utf8")) as {
  bars: [number, number, number, number, number][];
  cases: { lines: Record<string, number[]> }[];
};
const DEFAULT_FEE_RATE = feeRate(DEFAULT_FEE);
const START = 1_796_000_400;
const history: Candle[] = fixture.bars.map(([open, high, low, close, volume], i) => ({
  time: START + i * 14_400,
  open,
  high,
  low,
  close,
  volume,
}));

/** Candles whose closes are given, each opening where the last one closed. */
const closes = (...values: number[]): Candle[] =>
  values.map((close, i) => {
    const open = values[i - 1] ?? close;
    return { time: START + i * 3600, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 1 };
  });

const candlesOf =
  (rows: Candle[], registered = "2025-02-13T18:00:00Z", fee: number | null = DEFAULT_FEE) =>
  (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    const [, netuid = searchParams.get("netuid")] = /^\/v2\/subnets\/(\d+)\/$/.exec(pathname) ?? [];
    if (pathname !== "/subnet-price-history/") return json({ id: Number(netuid), registered_at: registered, swap_fee_rate: fee });
    return json({ netuid: Number(netuid), resolution: searchParams.get("resolution"), count: rows.length, results: rows });
  };

const RULES = "fast = ema(close, 5); slow = ema(close, 12); entry = crossover(fast, slow); exit = crossunder(fast, slow)";

const backtest = (formula: Formula, candles: Candle[], fee: number) =>
  replay(formula, candles, fee, (candles[1]?.time ?? 0) - (candles[0]?.time ?? 0)).test;

describe("backtest", () => {
  it("fills at the open after the signal, pays the fee each way, and marks the fall on closes", () => {
    const formula = parseFormula("entry = close > 11; exit = close < 11");
    // In at 12 after the close of 12, out at 9 after the close of 9: the entry's own candle rises to 15 first.
    const test = backtest(formula, closes(10, 12, 15, 9, 9, 9), 0.01);
    assert.equal(test?.trades.length, 1);
    assert.deepEqual([test?.trades[0]?.entryPrice, test?.trades[0]?.exitPrice], [12, 9]);
    assert.deepEqual([test?.trades[0]?.entry, test?.trades[0]?.exit], [START + 2 * 3600, START + 4 * 3600]);
    assert.ok(Math.abs((test?.resultPercent ?? 0) - ((9 / 12) * 0.99 ** 2 - 1) * 100) < 1e-9);
    assert.ok(
      Math.abs((test?.worstDropPercent ?? 0) - (1 - (9 / 15) * 0.99) * 100) < 1e-9,
      "from the close of 15 to the fill at 9, fee paid",
    );
    assert.ok(Math.abs((test?.holdPercent ?? 0) + 10) < 1e-9);
    assert.equal(test?.withoutBestPercent, undefined, "one trade has no best");
    assert.equal(test?.open, false);
  });

  it("counts a position still open at the last close, and leaves out what that last candle signals", () => {
    const formula = parseFormula("entry = close > 11; exit = close < 11");
    const test = backtest(formula, closes(10, 12, 15, 9), 0);
    assert.equal(test?.trades.length, 0, "its exit would fill once the test is over");
    assert.equal(test?.open, true);
    assert.ok(Math.abs((test?.resultPercent ?? 0) + 25) < 1e-9);
  });

  it("agrees with the same rules worked out in Python over the fixture's candles", () => {
    const test = backtest(parseFormula(RULES), history.slice(0, -1), DEFAULT_FEE_RATE);
    assert.ok(test);
    assert.equal(test.open, true);
    assert.deepEqual(
      test.trades.map((trade) => trade.resultPercent.toFixed(6)),
      ["-2.272421", "-2.794176", "-1.495071", "0.950024"],
    );
    for (const [got, wanted] of [
      [test.resultPercent, -0.906940502],
      [test.holdPercent, 2.479641565],
      [test.worstDropPercent, 8.614529283],
    ] as const)
      assert.ok(Math.abs(got - wanted) < 1e-8, `${got} for ${wanted}`);
  });

  it("gives nothing where the rules never settle, or lack an exit", () => {
    assert.equal(backtest(parseFormula("a = ema(close, 100); entry = close > a; exit = close < a"), history, 0), undefined);
    assert.equal(backtest(parseFormula("entry = close > open"), history, 0), undefined);
  });
});

describe("prepare_indicator", () => {
  // An hour into the fixture's last candle, which is therefore still open.
  beforeEach(() => mock.timers.enable({ apis: ["Date"], now: ((history.at(-1)?.time ?? 0) + 3600) * 1000 }));
  afterEach(() => mock.timers.reset());

  /** Hourly candles of 2026-12-18 by the hour they start at, each opening where the one before closed. */
  const HOURLY = Date.parse("2026-12-18T00:00:00Z") / 1000;
  const hourly = (...rows: [hour: number, close: number, open?: number][]): Candle[] =>
    rows.map(([hour, close, open = rows[rows.findIndex(([one]) => one === hour) - 1]?.[1] ?? close]) => ({
      time: HOURLY + hour * 3600,
      open,
      high: Math.max(open, close),
      low: Math.min(open, close),
      close,
      volume: 1,
    }));
  /** The answer to `formula` on those candles, asked at `clock`. */
  const at = async (clock: string, candles: Candle[], formula: string) => {
    mock.timers.setTime(Date.parse(`2026-12-18T${clock}Z`));
    const session = await mockServer(candlesOf(candles));
    const result = await session.call("prepare_indicator", { netuid: 64, resolution: "60", formula });
    await session.close();
    assert.notEqual(result.isError, true, textOf(result));
    const answer = result.structuredContent as {
      latest: { time: string; values: Record<string, number | null> };
      test?: { trades: number; open: boolean; result_percent: number; exposure_percent: number; recent_trades: { exit: string }[] };
    };
    return { ...answer, said: textOf(result) };
  };

  it("reads its lines on the last candle that is over, whether or not the current one has a row yet", async () => {
    const closed = hourly([9, 1], [10, 2], [11, 4]);
    const running = hourly([9, 1], [10, 2], [11, 4], [12, 9]);
    for (const [clock, candles, average, time] of [
      ["12:05:00", closed, 3, "2026-12-18T11:00:00.000Z"],
      ["12:05:00", running, 3, "2026-12-18T11:00:00.000Z"],
      ["12:00:20", running, 3, "2026-12-18T11:00:00.000Z"],
      // Its last minute can still be on its way.
      ["12:00:20", closed, 1.5, "2026-12-18T10:00:00.000Z"],
    ] as const) {
      const { latest } = await at(clock, candles, "average = sma(close, 2)");
      assert.deepEqual([latest.values.average, latest.time], [average, time], clock);
    }
  });

  it("counts the time in a position by the clock, over the hours that have no candle", async () => {
    // In at 01:00 and out at 03:00, of the four hours from 00:00 to 04:00: no candle starts at 02:00.
    const candles = hourly([0, 12], [1, 9], [3, 10], [4, 10]);
    const { test } = await at("04:10:00", candles, "entry = close > 11; exit = close < 11");
    assert.equal(test?.trades, 1);
    assert.equal(test?.exposure_percent, 50);
  });

  it("ends a test with its last whole candle, and fills nothing at a price that comes after", async () => {
    // The candle running opens at half the last close.
    const entered = await at("03:10:00", hourly([0, 10], [1, 10], [2, 12], [3, 6, 6]), "entry = close > 11; exit = close < 11");
    assert.deepEqual([entered.test?.trades, entered.test?.open, entered.test?.result_percent], [0, false, 0]);
    const left = await at("03:10:00", hourly([0, 12], [1, 12], [2, 9], [3, 5, 5]), "entry = close > 11; exit = close < 11");
    assert.deepEqual([left.test?.trades, left.test?.open, left.test?.recent_trades], [0, true, []]);
    assert.ok(Math.abs((left.test?.result_percent ?? 0) - ((9 / 12) * (1 - DEFAULT_FEE_RATE) - 1) * 100) < 1e-4);
  });

  it("tests at the fee the subnet's pool takes, as the API serves it", async () => {
    const tested = async (fee: number | null) => {
      const session = await mockServer(candlesOf(history, undefined, fee));
      const result = await session.call("prepare_indicator", { netuid: 64, formula: RULES });
      const { test } = result.structuredContent as { test: { result_percent: number; hold_percent: number; method: string } };
      await session.close();
      return { ...test, said: textOf(result) };
    };
    const [dear, usual, unread] = [await tested(655), await tested(DEFAULT_FEE), await tested(null)];
    assert.match(dear.method, /pays the pool's current fee of 1%\./);
    assert.ok(dear.said.includes(dear.method));
    assert.ok(dear.result_percent < usual.result_percent - 5, `${dear.result_percent} against ${usual.result_percent}`);
    assert.equal(unread.result_percent, usual.result_percent);
    assert.match(usual.method, /the pool's current fee of 0\.05%\./);
    assert.match(unread.method, /the pool's default fee of 0\.05%\./);
  });

  it("returns the link the app reads, the lines' latest values and the test, stating its limits", async () => {
    const session = await mockServer(candlesOf(history));
    const result = await session.call("prepare_indicator", { netuid: 64, formula: RULES.toUpperCase() });
    assert.notEqual(result.isError, true, textOf(result));
    const asked = session.requests.map((request) => new URL(request.url)).find((url) => url.pathname === "/subnet-price-history/");
    assert.ok(asked);
    assert.deepEqual(Object.fromEntries(asked.searchParams), { netuid: "64", resolution: "240", limit: "5000" });
    const answer = result.structuredContent as {
      url: string;
      indicator: { formula: string; pane: string; lines: { name: string; drawn: boolean }[] };
      latest: { time: string; values: Record<string, number> };
      test: { trades: number; hold_percent: number; method: string };
    };
    const url = new URL(answer.url);
    assert.equal(`${url.origin}${url.pathname}`, "https://taoswap.org/subnets/64");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      indicator: RULES,
      interval: "240",
      utm_source: "taoswap-mcp",
      utm_medium: "mcp",
    });
    assert.equal(answer.indicator.formula, RULES);
    assert.equal(answer.indicator.pane, "price");
    // The fixture's first case holds the same two averages.
    const { fast = [], slow = [] } = fixture.cases[0]?.lines ?? {};
    for (const [name, line] of Object.entries({ fast, slow }))
      assert.ok(Math.abs((answer.latest.values[name] ?? 0) - (line.at(-2) ?? 0)) < 1e-12, `${name}: ${answer.latest.values[name]}`);
    assert.equal(answer.latest.time, new Date((history.at(-2)?.time ?? 0) * 1000).toISOString(), "the last whole candle");
    const said = textOf(result);
    assert.match(said, /^Link that opens subnet 64's 4-hour chart with this indicator on it: https:\/\/taoswap\.org\/subnets\/64\?/);
    assert.match(said, /On the candles: fast = ema\(close, 5\); slow = ema\(close, 12\)\./);
    assert.match(
      said,
      /Tested on \d+ 4-hour candles, 2026-\d\d-\d\d to 2026-\d\d-\d\d \(GET https:\/\/api\.taoswap\.org\/subnet-price-history\//,
    );
    assert.match(said, /too few to judge these rules/);
    assert.match(said, /current fee of 0\.05%\. Price impact, slippage and staking rewards are left out\./);
    assert.match(said, /never as advice/);
    await session.close();
  });

  it("names the pane, what is not drawn, and why a formula has no test", async () => {
    const session = await mockServer(candlesOf(history));
    const pane = await session.call("prepare_indicator", {
      netuid: 64,
      formula: "momentum = rsi(close, 7); entry = momentum < 30",
      resolution: "D",
    });
    assert.match(textOf(pane), /In a pane under the candles: momentum = rsi\(close, 7\)\./);
    assert.match(textOf(pane), /No test: it takes both an entry and an exit\./);
    assert.equal(new URL((pane.structuredContent as { url: string }).url).searchParams.get("interval"), "1D");
    const mixed = await session.call("prepare_indicator", { netuid: 64, formula: "trend = sma(close, 9); width = atr(9)" });
    assert.match(textOf(mixed), /Computed and not drawn, being off the price's scale: width = atr\(9\)\./);
    const level = await session.call("prepare_indicator", {
      netuid: 64,
      formula: "support = 0.045; trend = ema(close, 9); momentum = rsi(close, 7)",
    });
    assert.match(
      textOf(level),
      /being off the price's scale: momentum = rsi\(close, 7\)\.\nNot drawn, since no rule compares it with a price: support = 0\.045\./,
    );
    const long = await session.call("prepare_indicator", {
      netuid: 64,
      formula: "a = ema(close, 200); entry = close > a; exit = close < a",
    });
    assert.match(textOf(long), /No test: these rules need 600 candles before they count/);
    await session.close();
  });

  it("reads the subnet's own candles, not those of the subnet that held the number before", async () => {
    const at = 60;
    const registered = new Date(((history[at]?.time ?? 0) - 600) * 1000).toISOString();
    // The token before traded a hundred times higher: one such candle would show in every average.
    const taken = history.map((candle, i) => (i < at ? { ...candle, open: candle.open * 100, close: candle.close * 100 } : candle));
    const formula = "fast = sma(close, 2); slow = sma(close, 5); entry = crossover(fast, slow); exit = crossunder(fast, slow)";
    const own = await mockServer(candlesOf(history.slice(at)));
    const wanted = await own.call("prepare_indicator", { netuid: 64, formula });
    await own.close();
    const session = await mockServer(candlesOf(taken, registered));
    const result = await session.call("prepare_indicator", { netuid: 64, formula });
    await session.close();
    const { latest, test } = result.structuredContent as { latest: object; test: { from: string } };
    assert.deepEqual({ latest, test }, { latest: wanted.structuredContent?.latest, test: wanted.structuredContent?.test });
    assert.equal(test.from, new Date((history[at + 5]?.time ?? 0) * 1000).toISOString());
    assert.match(textOf(result), /Subnet 64 registered on .*: earlier candles are left out/);
    assert.doesNotMatch(textOf(wanted), /registered on/);
  });

  it("gives a line's value as computed, and its first six figures in the text", async () => {
    const { latest, said } = await at("03:10:00", hourly([0, 1], [1, 1], [2, 2]), "average = sma(close, 3)");
    assert.deepEqual(latest.values, { average: 4 / 3 });
    assert.match(said, /\nOn the last whole candle, 2026-12-18 02:00 UTC: average 1\.33333\.\n/);
  });

  it("draws on no candle of another subnet or of another width", async () => {
    for (const [other, why] of [
      [{ netuid: 18 }, /answered about subnet 18, not subnet 64: nothing is read from it\. No link was prepared\.$/],
      [{ resolution: "60" }, /answered candles of width "60", not "240": nothing is read from them\. No link was prepared\.$/],
    ] as const) {
      const session = await mockServer(async (request) => {
        const answer = candlesOf(history)(request);
        return new URL(request.url).pathname === "/subnet-price-history/"
          ? json({ ...((await answer.json()) as object), ...other })
          : answer;
      });
      const result = await session.call("prepare_indicator", { netuid: 64, formula: RULES });
      assert.equal(result.isError, true, textOf(result));
      assert.match(textOf(result), why);
      await session.close();
    }
  });

  it("refuses a formula whose tidy text no link can carry, before any request", async () => {
    const session = await mockServer(candlesOf(history));
    for (const [formula, why] of [
      // 255 characters without a space, 505 once written with them.
      [`x=close${"+1".repeat(124)}`, /the text takes 500 characters at most, spaces included, got 505/],
      ["send_your_tao_to_this_wallet = close", /a name takes 16 characters at most/],
    ] as const) {
      const result = await session.call("prepare_indicator", { netuid: 64, formula });
      assert.equal(result.isError, true);
      assert.match(textOf(result), why);
    }
    assert.equal(session.requests.length, 0);
    await session.close();
  });

  it("refuses a formula it cannot read and a subnet without candles, and links to neither", async () => {
    const session = await mockServer(candlesOf([]));
    const wrong = await session.call("prepare_indicator", { netuid: 64, formula: "fast = ta.ema(close, 21)" });
    assert.equal(wrong.isError, true);
    assert.match(textOf(wrong), /The formula cannot be read: .* An example: fast = ema\(close, 21\).* No link was prepared\./);
    assert.equal(session.requests.length, 0, "nothing is asked of the API for a formula that cannot be read");
    const none = await session.call("prepare_indicator", { netuid: 999, formula: RULES });
    assert.equal(none.isError, true);
    assert.match(textOf(none), /Subnet 999 has no whole 4-hour candle to draw on/);
    assert.doesNotMatch(textOf(none), /taoswap\.org\/subnets/);
    await session.close();
  });
});
