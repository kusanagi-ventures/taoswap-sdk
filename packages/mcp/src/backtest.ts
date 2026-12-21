/** What an indicator's rules would have done on past candles, each decision taken on a candle's close and filled at the next one's open. */

import type { Bar, Formula } from "./formula.ts";

export interface Candle extends Bar {
  /** Its start, in UNIX seconds. */
  time: number;
}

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
  /** The share of the candles spent in a position. */
  exposurePercent: number;
  /** The result had its best trade never happened, once two trades or more closed. */
  withoutBestPercent: number | undefined;
}

const percent = (ratio: number) => (ratio - 1) * 100;

/** Undefined where the history is too short for the rules to settle, or the formula has no entry and exit to follow. */
export function backtest(formula: Formula, candles: Candle[], feeRate: number): Backtest | undefined {
  const first = candles[formula.settles];
  const last = candles.at(-2);
  if (!formula.entry || !formula.exit || !first || !last || last.time <= first.time) return undefined;
  const run = formula.start();
  const trades: TestedTrade[] = [];
  let held: { time: number; price: number; paid: number } | undefined;
  let worth = 1;
  let marked = 1;
  let peak = 1;
  let drop = 0;
  let inside = 0;
  // The last candle only fills an order: it may still be open, so nothing is decided on it.
  for (let i = 0; i < candles.length - 1; i++) {
    const candle = candles[i] as Candle;
    const next = candles[i + 1] as Candle;
    const { entry, exit } = run.at(i, candle);
    if (i < formula.settles) continue;
    if (held) inside++;
    marked = held ? (worth * candle.close) / held.paid : worth;
    peak = Math.max(peak, marked);
    drop = Math.max(drop, 1 - marked / peak);
    if (entry) held = { time: next.time, price: next.open, paid: next.open / (1 - feeRate) };
    else if (exit && held) {
      const gain = (next.open * (1 - feeRate)) / held.paid;
      trades.push({ entry: held.time, entryPrice: held.price, exit: next.time, exitPrice: next.open, resultPercent: percent(gain) });
      worth *= gain;
      held = undefined;
    }
  }
  const best = trades.length > 1 ? Math.max(...trades.map((trade) => trade.resultPercent)) : undefined;
  const count = candles.length - 1 - formula.settles;
  return {
    from: first.time,
    to: last.time,
    candles: count,
    trades,
    won: trades.filter((trade) => trade.resultPercent > 0).length,
    open: held !== undefined,
    resultPercent: percent(held ? (worth * last.close) / held.paid : worth),
    holdPercent: percent(last.close / first.open),
    worstDropPercent: drop * 100,
    exposurePercent: (inside / count) * 100,
    withoutBestPercent: best === undefined ? undefined : percent((held ? (worth * last.close) / held.paid : worth) / (1 + best / 100)),
  };
}
