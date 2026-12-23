/** An indicator read over past candles, and what its rules would have done: decided on a candle's close, filled at the next one's open. */

import type { Candle } from "./computed.ts";
import type { Formula } from "./formula.ts";

export interface TestedTrade {
  entry: number;
  entryPrice: number;
  exit: number;
  exitPrice: number;
  resultPercent: number;
}

export interface Backtest {
  /** The first and the last candle tested, by their start. */
  from: number;
  to: number;
  candles: number;
  trades: TestedTrade[];
  won: number;
  /** Whether the last entry has met no exit yet: `resultPercent` then counts it at the last close. */
  open: boolean;
  resultPercent: number;
  /** What buying on the first candle and holding would have given. */
  holdPercent: number;
  /** The deepest fall from a peak, on closes. */
  worstDropPercent: number;
  /** The share of the time spent in a position. */
  exposurePercent: number;
  /** The result had its best trade never happened, once two trades or more closed. */
  withoutBestPercent: number | undefined;
}

export interface Replay {
  /** Each line on the last whole candle, NaN without a value. */
  latest: number[];
  /** Undefined where the history is too short for the rules to settle, or the formula has no entry and exit to follow. */
  test: Backtest | undefined;
}

const percent = (ratio: number) => (ratio - 1) * 100;

/**
 * One pass over whole candles of `width` seconds, since a shared server answers everyone on one thread. The test ends when the last one
 * does: what that one signals would fill later, and is left out.
 */
export function replay(formula: Formula, candles: Candle[], feeRate: number, width: number): Replay {
  const first = candles[formula.settles];
  const last = candles.at(-1);
  const run = formula.start();
  const trades: TestedTrade[] = [];
  let latest: number[] = [];
  let held: { time: number; price: number; paid: number } | undefined;
  let worth = 1;
  let marked = 1;
  let peak = 1;
  let drop = 0;
  let inside = 0;
  let elapsed = 0;
  for (const [i, candle] of candles.entries()) {
    const next = candles[i + 1];
    const { values, entry, exit } = run.at(i, candle);
    latest = values;
    if (i < formula.settles) continue;
    // A bucket without a price has no candle: the time runs on to the next one.
    const lasted = next ? next.time - candle.time : width;
    elapsed += lasted;
    if (held) inside += lasted;
    marked = held ? (worth * candle.close) / held.paid : worth;
    peak = Math.max(peak, marked);
    drop = Math.max(drop, 1 - marked / peak);
    if (!next) break;
    if (entry) held = { time: next.time, price: next.open, paid: next.open / (1 - feeRate) };
    else if (exit && held) {
      const gain = (next.open * (1 - feeRate)) / held.paid;
      trades.push({ entry: held.time, entryPrice: held.price, exit: next.time, exitPrice: next.open, resultPercent: percent(gain) });
      worth *= gain;
      held = undefined;
    }
  }
  if (!formula.entry || !formula.exit || !first || !last || last.time <= first.time) return { latest, test: undefined };
  const best = trades.length > 1 ? Math.max(...trades.map((trade) => trade.resultPercent)) : undefined;
  const result = held ? (worth * last.close) / held.paid : worth;
  return {
    latest,
    test: {
      from: first.time,
      to: last.time,
      candles: candles.length - formula.settles,
      trades,
      won: trades.filter((trade) => trade.resultPercent > 0).length,
      open: held !== undefined,
      resultPercent: percent(result),
      holdPercent: percent(last.close / first.open),
      worstDropPercent: drop * 100,
      exposurePercent: (inside / elapsed) * 100,
      withoutBestPercent: best === undefined ? undefined : percent(result / (1 + best / 100)),
    },
  };
}
