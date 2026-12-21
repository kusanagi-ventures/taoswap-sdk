import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { type Bar, FormulaError, parseFormula } from "../src/formula.ts";

interface Fixture {
  bars: [number, number, number, number, number][];
  cases: {
    formula: string;
    text: string;
    overlay: boolean;
    settles: number;
    depth: number;
    drawn: string[];
    lines: Record<string, (number | null)[]>;
    entries: number[];
    exits: number[];
  }[];
  errors: [string, string][];
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/formula.json", import.meta.url), "utf8")) as Fixture;
const bars: Bar[] = fixture.bars.map(([open, high, low, close, volume]) => ({ open, high, low, close, volume }));

const close = (got: number | undefined, wanted: number | null | undefined, where: string) => {
  if (wanted === null || wanted === undefined) return assert.ok(Number.isNaN(got), `${where}: ${got} where there is no value yet`);
  assert.ok(Math.abs((got ?? Number.NaN) - wanted) <= 1e-9 * Math.max(1, Math.abs(wanted)), `${where}: ${got} for ${wanted}`);
};

describe("the indicator language", () => {
  for (const wanted of fixture.cases)
    it(`reads ${wanted.text}`, () => {
      const formula = parseFormula(wanted.formula);
      assert.equal(formula.text, wanted.text);
      assert.equal(parseFormula(formula.text).text, formula.text, "its tidy form parses to itself");
      assert.equal(formula.overlay, wanted.overlay);
      assert.deepEqual([formula.settles, formula.depth], [wanted.settles, wanted.depth]);
      const names = formula.lines.map((line) => line.name);
      assert.deepEqual(names, Object.keys(wanted.lines));
      assert.deepEqual(
        formula.lines.filter((line) => line.drawn).map((line) => line.name),
        wanted.drawn,
      );
      const run = formula.start();
      const entries: number[] = [];
      const exits: number[] = [];
      bars.forEach((bar, i) => {
        // A live bar is read again at each trade: only its last reading may count.
        run.at(i, { ...bar, high: bar.high * 1.5, low: bar.low / 2, close: bar.close * (i % 2 ? 1.4 : 0.7) });
        const moment = run.at(i, bar);
        names.forEach((name, k) => {
          close(moment.values[k], wanted.lines[name]?.[i], `${name} on bar ${i}`);
        });
        if (moment.entry) entries.push(i);
        if (moment.exit) exits.push(i);
      });
      assert.deepEqual({ entries, exits }, { entries: wanted.entries, exits: wanted.exits });
    });

  it("refuses what it does not know, saying why", () => {
    for (const [formula, why] of fixture.errors)
      assert.throws(
        () => parseFormula(formula),
        (caught: unknown) => caught instanceof FormulaError && caught.message.includes(why),
        `${formula.slice(0, 60)} should say ${why}`,
      );
  });

  // The hosted server runs it on the one thread that every other caller waits for.
  it("reads the heaviest formula it takes over 5,000 bars in a quarter of a second", () => {
    const run = parseFormula("a = stdev(close, 500) + stdev(high, 500)").start();
    const started = performance.now();
    for (let i = 0; i < 5000; i++) run.at(i, bars[i % bars.length] as Bar);
    assert.ok(performance.now() - started < 250, `${Math.round(performance.now() - started)} ms`);
  });
});
