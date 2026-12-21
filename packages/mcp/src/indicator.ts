import { DEFAULT_APP_URL } from "taoswap";
import { z } from "zod";
import { UTM } from "./actions.ts";
import { type Backtest, backtest, type Candle } from "./backtest.ts";
import { type ComputedTool, Refused, round, signed, stamp } from "./computed.ts";
import { DEFAULT_FEE_RATE } from "./estimate.ts";
import { FORMULA_LENGTH, type Formula, FormulaError, MAX_BARS, MAX_LINES, parseFormula } from "./formula.ts";

/** The history a test reads: every 4-hour candle since alpha trades, and what keeps an answer of the API under a second. */
const TEST_CANDLES = 5000;
/** Fewer closed trades than this prove nothing, whatever they gained. */
const FEW_TRADES = 10;
const RECENT_TRADES = 10;

const WIDTHS: Record<string, string> = {
  "1": "1-minute",
  "5": "5-minute",
  "15": "15-minute",
  "30": "30-minute",
  "60": "1-hour",
  "240": "4-hour",
  D: "daily",
  W: "weekly",
};

const EXAMPLE =
  "fast = ema(close, 21); slow = ema(close, 55); entry = crossover(fast, slow) and rsi(close, 14) > 50; exit = crossunder(fast, slow)";
const FEE = `${Number((DEFAULT_FEE_RATE * 100).toPrecision(2))}%`;
const METHOD = `Each order fills at the open that follows its signal and pays the pool's default fee of ${FEE}. Price impact, slippage and staking rewards are left out.`;
const CAVEAT =
  "What a rule did on past candles says nothing of what it will do: tell the user so, and give this as information, never as advice.";

/** The chart's page with the indicator drawn, in the only form the app reads: the formula as the parser wrote it back. */
export function indicatorLink(netuid: number, formula: Formula, resolution: string): string {
  const url = new URL(`/subnets/${netuid}`, DEFAULT_APP_URL);
  url.searchParams.set("indicator", formula.text);
  url.searchParams.set("interval", /^\d+$/.test(resolution) ? resolution : `1${resolution}`);
  for (const [key, value] of Object.entries(UTM)) url.searchParams.set(`utm_${key}`, value);
  return url.toString();
}

function read(source: string): Formula {
  try {
    return parseFormula(source);
  } catch (caught) {
    if (caught instanceof FormulaError)
      throw new Refused(`The formula cannot be read: ${caught.message}. An example: ${EXAMPLE}. No link was prepared.`);
    throw caught;
  }
}

/** What a test showed, in the order a reader needs it. */
function verdict(test: Backtest, width: string, url: string): string[] {
  const closed = test.trades.length;
  const lines = [
    `Tested on ${test.candles.toLocaleString("en-US")} ${width} candles, ${stamp(test.from, true)} to ${stamp(test.to, true)} (GET ${url}): ${closed} ${closed === 1 ? "trade" : "trades"} closed, ${test.won} of them gaining${test.open ? ", one still open" : ""}. The rules gave ${signed(test.resultPercent)}, holding from the first candle ${signed(test.holdPercent)}. Deepest fall ${test.worstDropPercent.toFixed(1)}%, in a position ${test.exposurePercent.toFixed(0)}% of the time.`,
  ];
  if (closed < FEW_TRADES) lines.push(`${closed} closed ${closed === 1 ? "trade is" : "trades are"} too few to judge these rules.`);
  if (test.withoutBestPercent !== undefined && test.resultPercent > 0) {
    const best = Math.max(...test.trades.map((trade) => trade.resultPercent));
    const without = signed(test.withoutBestPercent);
    lines.push(
      test.withoutBestPercent < 0
        ? `One trade makes the whole result: without its ${signed(best)}, the rules lose, at ${without}.`
        : `Without its best trade, ${signed(best)}, the result is ${without}.`,
    );
  }
  return [...lines, METHOD, CAVEAT];
}

const figures = z.record(z.string(), z.number().nullable());

export const prepareIndicator: ComputedTool = {
  name: "prepare_indicator",
  title: "Prepare a chart indicator",
  operations: ["/subnet-price-history/"],
  description: `Draws an indicator of your own on a subnet's price chart and tests its rules: returns a taoswap.org link that opens the chart with its lines, entries and exits on it, the latest value of each line, and what the rules would have done on the last ${TEST_CANDLES.toLocaleString("en-US")} candles, holding included. The indicator is one line of text, which the app parses and never runs as code. It signs and sends nothing, and places no order. Give the user the link whole, with the test's limits.`,
  input: z.strictObject({
    netuid: z.number().int().min(1).max(65535).describe("The subnet whose chart to draw on, 1 or more: root has no price to chart."),
    formula: z
      .string()
      .describe(
        `Parts separated by semicolons, each "name = formula", ${FORMULA_LENGTH} characters at most. A named part is a line, ${MAX_LINES} at most, which later parts can use; entry and exit are the two rules, conditions both, and a test needs both. Values: open, high, low, close, volume, hl2, hlc3, ohlc4, numbers. Functions: sma, ema, rma, wma, stdev, highest, lowest and rsi take (value, bars); atr(bars); crossover(a, b), crossunder(a, b); abs, max, min. Bars are whole numbers up to ${MAX_BARS}. Also + - * /, > < >= <=, and, or, not, parentheses, and x[1] for x one bar earlier. Example: ${EXAMPLE}`,
      ),
    resolution: z
      .enum(["1", "5", "15", "30", "60", "240", "D", "W"])
      .optional()
      .describe("Candle width in minutes, or D, W: the chart opens on it and the test reads it. 240 by default."),
  }),
  output: z.object({
    url: z.string(),
    indicator: z.object({
      netuid: z.number(),
      resolution: z.string(),
      formula: z.string(),
      lines: z.array(z.object({ name: z.string(), formula: z.string(), drawn: z.boolean() })),
      entry: z.string().optional(),
      exit: z.string().optional(),
      pane: z.enum(["price", "own"]),
    }),
    latest: z.object({ time: z.string(), values: figures }),
    test: z
      .object({
        from: z.string(),
        to: z.string(),
        candles: z.number(),
        trades: z.number(),
        won: z.number(),
        open: z.boolean(),
        result_percent: z.number(),
        hold_percent: z.number(),
        worst_drop_percent: z.number(),
        exposure_percent: z.number(),
        without_best_percent: z.number().optional(),
        recent_trades: z.array(
          z.object({
            entry: z.string(),
            entry_price: z.number(),
            exit: z.string(),
            exit_price: z.number(),
            result_percent: z.number(),
          }),
        ),
        method: z.string(),
      })
      .optional(),
    candles_url: z.string(),
    note: z.string(),
  }),
  async run(args, { client, signal }) {
    const { netuid, formula: source, resolution = "240" } = args as { netuid: number; formula: string; resolution?: string };
    const formula = read(source);
    const query = { netuid, resolution, limit: TEST_CANDLES } as const;
    const candlesUrl = client.url("/subnet-price-history/", query);
    const { data } = await client.request("/subnet-price-history/", query, { signal });
    const candles = ((data as { results?: Candle[] } | null)?.results ?? []).filter((candle) => Number.isFinite(candle?.close));
    // The last candle may still be open: the one before it is the last whole one.
    const last = candles.at(-2);
    if (!last)
      throw new Refused(
        `Subnet ${netuid} has no ${WIDTHS[resolution]} candles to draw on: GET ${candlesUrl} answered ${candles.length}. No link was prepared.`,
      );
    const run = formula.start();
    let values: number[] = [];
    for (const [i, candle] of candles.slice(0, -1).entries()) values = run.at(i, candle).values;
    const latest = Object.fromEntries(
      formula.lines.map((line, i) => [line.name, Number.isFinite(values[i]) ? round(values[i] as number) : null]),
    );
    const test = backtest(formula, candles, DEFAULT_FEE_RATE);
    const url = indicatorLink(netuid, formula, resolution);
    const drawn = formula.lines.filter((line) => line.drawn);
    const hidden = formula.lines.filter((line) => !line.drawn);
    const width = WIDTHS[resolution] ?? resolution;
    const where = formula.overlay ? "On the candles" : "In a pane under the candles";
    const text = [
      `Link that opens subnet ${netuid}'s ${width} chart with this indicator on it: ${url}`,
      ...(drawn.length ? [`${where}: ${drawn.map((line) => `${line.name} = ${line.text}`).join("; ")}.`] : []),
      ...(hidden.length
        ? [`Computed and not drawn, being off the price's scale: ${hidden.map((line) => `${line.name} = ${line.text}`).join("; ")}.`]
        : []),
      ...(formula.entry ? [`Entry: ${formula.entry}. ${formula.exit ? `Exit: ${formula.exit}.` : "No exit."}`] : []),
      ...(formula.lines.length
        ? [
            `On the last whole candle, ${stamp(last.time)}: ${Object.entries(latest)
              .map(([name, value]) => `${name} ${value ?? "not known yet"}`)
              .join(", ")}.`,
          ]
        : []),
      ...(test
        ? verdict(test, width, candlesUrl)
        : [
            formula.entry && formula.exit
              ? `No test: these rules need ${formula.settles} candles before they count, and GET ${candlesUrl} answered ${candles.length}.`
              : "No test: it takes both an entry and an exit.",
          ]),
    ].join("\n");
    return {
      structured: {
        url,
        indicator: {
          netuid,
          resolution,
          formula: formula.text,
          lines: formula.lines.map(({ name, text: written, drawn: shown }) => ({ name, formula: written, drawn: shown })),
          ...(formula.entry ? { entry: formula.entry } : {}),
          ...(formula.exit ? { exit: formula.exit } : {}),
          pane: formula.overlay ? "price" : "own",
        },
        latest: { time: new Date(last.time * 1000).toISOString(), values: latest },
        ...(test
          ? {
              test: {
                from: new Date(test.from * 1000).toISOString(),
                to: new Date(test.to * 1000).toISOString(),
                candles: test.candles,
                trades: test.trades.length,
                won: test.won,
                open: test.open,
                result_percent: round(test.resultPercent),
                hold_percent: round(test.holdPercent),
                worst_drop_percent: round(test.worstDropPercent),
                exposure_percent: round(test.exposurePercent),
                ...(test.withoutBestPercent === undefined ? {} : { without_best_percent: round(test.withoutBestPercent) }),
                recent_trades: test.trades.slice(-RECENT_TRADES).map((trade) => ({
                  entry: new Date(trade.entry * 1000).toISOString(),
                  entry_price: trade.entryPrice,
                  exit: new Date(trade.exit * 1000).toISOString(),
                  exit_price: trade.exitPrice,
                  result_percent: round(trade.resultPercent),
                })),
                method: METHOD,
              },
            }
          : {}),
        candles_url: candlesUrl,
        note: CAVEAT,
      },
      text,
    };
  },
};
