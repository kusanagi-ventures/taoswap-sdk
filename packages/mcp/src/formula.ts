/**
 * The language of a chart indicator: named lines and two rules, as text, such as
 * `fast = ema(close, 21); slow = ema(close, 55); entry = crossover(fast, slow); exit = crossunder(fast, slow)`.
 * The text is parsed against the names below and never run as code. taoswap.org draws the links that carry it with the same file,
 * and both copies answer to test/fixtures/formula.json.
 */

export interface Bar {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** What a formula gets wrong, in words its author can act on. */
export class FormulaError extends Error {
  override readonly name = "FormulaError";
}

export const FORMULA_LENGTH = 500;
/** Named parts of a formula, a condition counted too: a chart draws no more lines, and shows every name. */
export const MAX_LINES = 8;
/** A name labels a line and stays too short for a sentence: a link shows it on a page that holds a wallet. */
export const NAME_LENGTH = 16;
export const MAX_BARS = 500;
/** All the windows of a formula together, since each one is read again on each bar. */
export const MAX_WINDOWS = 1000;

/** A table's own entry, never one its prototype lends, such as `constructor`. */
const own = <T>(table: Record<string, T>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

const SOURCES: Record<string, (bar: Bar) => number> = {
  open: (b) => b.open,
  high: (b) => b.high,
  low: (b) => b.low,
  close: (b) => b.close,
  volume: (b) => b.volume,
  hl2: (b) => (b.high + b.low) / 2,
  hlc3: (b) => (b.high + b.low + b.close) / 3,
  ohlc4: (b) => (b.open + b.high + b.low + b.close) / 4,
};

/**
 * What a value measures, which decides where it can be drawn. `price` and `volume` are the powers of each it holds, and `weight` how
 * many times it counts them: `2 * ema - ema(ema)` is still one price, `close - open` none, and a plain number is its own weight.
 */
interface Measure {
  price: number;
  volume: number;
  weight: number;
  /** A number written in the formula, the same on every bar. */
  fixed: boolean;
}

const measured = (price: number, volume: number, weight: number): Measure => ({ price, volume, weight, fixed: false });
const PRICE = measured(1, 0, 1);
const GAP = measured(1, 0, 0);
const VOLUME = measured(0, 1, 1);
/** An index or a ratio, such as an RSI: no number of prices. */
const OTHER = measured(0, 0, Number.NaN);
const fixed = (weight: number): Measure => ({ price: 0, volume: 0, weight, fixed: true });

/** Whether it reads on the candles' scale: about one price, a band 2% over it included. */
const isPrice = ({ price, volume, weight }: Measure): boolean => price === 1 && volume === 0 && weight > 0.5 && weight < 2;

/** One value per bar, NaN where there is none; a condition is 1 or 0, and NaN where it has no answer. */
type Series = number[];

const at = (series: Series, i: number): number => series[i] ?? Number.NaN;

const mean = (x: Series, n: number, i: number): number => {
  let sum = 0;
  for (let k = i - n + 1; k <= i; k++) sum += at(x, k);
  return sum / n;
};

/** An average that keeps `1 - weight` of its last value, seeded with the plain mean of the first `n`. */
const smooth = (x: Series, out: Series, n: number, weight: number, i: number): number => {
  const last = at(out, i - 1);
  return Number.isNaN(last) ? mean(x, n, i) : last + weight * (at(x, i) - last);
};

const extreme = (pick: (a: number, b: number) => number) => (x: Series, n: number, i: number) => {
  let best = at(x, i);
  for (let k = i - n + 1; k < i; k++) best = pick(best, at(x, k));
  return best;
};

interface Averaging {
  /** The value on bar `i`, from the argument's series and the function's own values before it. */
  value(x: Series, n: number, i: number, out: Series): number;
  /** Bars before the value stands: a recursive average carries its seed for several times its length. */
  settles(n: number): number;
  /** A spread around an average keeps its unit and holds none of it. */
  spread?: true;
}

/** Functions of a value and a number of bars. */
const AVERAGES: Record<string, Averaging> = {
  sma: { value: mean, settles: (n) => n - 1 },
  ema: { value: (x, n, i, out) => smooth(x, out, n, 2 / (n + 1), i), settles: (n) => 3 * n },
  rma: { value: (x, n, i, out) => smooth(x, out, n, 1 / n, i), settles: (n) => 6 * n },
  wma: {
    value: (x, n, i) => {
      let sum = 0;
      for (let k = 0; k < n; k++) sum += (n - k) * at(x, i - k);
      return (2 * sum) / (n * (n + 1));
    },
    settles: (n) => n - 1,
  },
  stdev: {
    value: (x, n, i) => {
      const middle = mean(x, n, i);
      let sum = 0;
      for (let k = i - n + 1; k <= i; k++) sum += (at(x, k) - middle) ** 2;
      return Math.sqrt(sum / n);
    },
    settles: (n) => n - 1,
    spread: true,
  },
  highest: { value: extreme(Math.max), settles: (n) => n - 1 },
  lowest: { value: extreme(Math.min), settles: (n) => n - 1 },
};

const COMPARISONS: Record<string, (a: number, b: number) => boolean> = {
  ">": (a, b) => a > b,
  "<": (a, b) => a < b,
  ">=": (a, b) => a >= b,
  "<=": (a, b) => a <= b,
};

const ARITHMETIC: Record<string, (a: number, b: number) => number> = {
  "+": (a, b) => a + b,
  "-": (a, b) => a - b,
  "*": (a, b) => a * b,
  "/": (a, b) => (b === 0 ? Number.NaN : a / b),
};

export const FUNCTIONS = [...Object.keys(AVERAGES), "rsi", "atr", "crossover", "crossunder", "abs", "max", "min"];
const WORDS = new Set([...Object.keys(SOURCES), ...FUNCTIONS, "and", "or", "not", "entry", "exit"]);

type Node = { number: number } | { name: string } | { call: string; args: Node[] };
interface Statement {
  name: string;
  text: string;
  node: Node;
}

const TOKEN = /\s*(\d+(?:\.\d+)?|\.\d+|[a-z_][a-z0-9_]*|>=|<=|[-+*/()<>=,;[\]])/y;

function tokenize(source: string): string[] {
  const tokens: string[] = [];
  const text = source.toLowerCase().replace(/[\r\n]+/g, ";");
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.trimEnd().length) {
    const from = TOKEN.lastIndex;
    const token = TOKEN.exec(text)?.[1];
    if (token === undefined) throw new FormulaError(`${JSON.stringify(text.slice(from).trim().slice(0, 20))} is not part of the language`);
    tokens.push(token);
  }
  return tokens;
}

/** Tokens as one tidy line, the only form a link carries: nothing the parser did not read is left in it. */
function tidy(tokens: string[]): string {
  let text = "";
  tokens.forEach((token, i) => {
    const before = tokens[i - 1];
    const unary =
      token === "-" && (before === undefined || !/^[\w.)\]]/.test(before) || before === "and" || before === "or" || before === "not");
    const binary = /^(?:[-+*/<>=]|[<>]=|and|or)$/.test(token) && !unary;
    if (binary) text += ` ${token} `;
    else text += token === "," || token === ";" ? `${token} ` : token === "not" ? "not " : token;
  });
  return text;
}

const tooLong = (length: number) => new FormulaError(`the text takes ${FORMULA_LENGTH} characters at most, spaces included, got ${length}`);

/** Splits the text into statements and reads each one, by precedence: or, and, not, comparison, sum, product, sign, [bars ago]. */
function parse(source: string): Statement[] {
  if (source.length > FORMULA_LENGTH) throw tooLong(source.length);
  const all = tokenize(source);
  const statements: Statement[] = [];
  let tokens: string[] = [];
  let next = 0;

  const peek = () => tokens[next];
  const take = (...wanted: string[]): string | undefined => {
    const token = peek();
    return token !== undefined && wanted.includes(token) ? tokens[next++] : undefined;
  };
  const expect = (wanted: string) => {
    if (!take(wanted))
      throw new FormulaError(`expected ${JSON.stringify(wanted)} before ${JSON.stringify(peek() ?? "the end")} in "${tidy(tokens)}"`);
  };
  const chain =
    (operand: () => Node, ...operators: string[]) =>
    (): Node => {
      let left = operand();
      for (let operator = take(...operators); operator; operator = take(...operators)) left = { call: operator, args: [left, operand()] };
      return left;
    };

  const atom = (): Node => {
    const token = tokens[next++];
    if (token === undefined) throw new FormulaError(`"${tidy(tokens)}" stops too early`);
    if (/^[\d.]/.test(token)) return { number: Number(token) };
    if (token === "(") {
      const inner = anything();
      expect(")");
      return inner;
    }
    if (!/^[a-z_]/.test(token)) throw new FormulaError(`${JSON.stringify(token)} is out of place in "${tidy(tokens)}"`);
    if (!take("(")) return { name: token };
    const args = [anything()];
    while (take(",")) args.push(anything());
    expect(")");
    return { call: token, args };
  };
  const ago = (): Node => {
    let node = atom();
    while (take("[")) {
      node = { call: "[]", args: [node, atom()] };
      expect("]");
    }
    return node;
  };
  const sign = (): Node => (take("-") ? { call: "-", args: [{ number: 0 }, sign()] } : ago());
  const product = chain(sign, "*", "/");
  const sum = chain(product, "+", "-");
  const comparison = chain(sum, ...Object.keys(COMPARISONS));
  const negation = (): Node => (take("not") ? { call: "not", args: [negation()] } : comparison());
  const both = chain(negation, "and");
  const anything = chain(both, "or");

  let from = 0;
  for (let i = 0; i <= all.length; i++) {
    if (i < all.length && all[i] !== ";") continue;
    tokens = all.slice(from, i);
    from = i + 1;
    if (tokens.length === 0) continue;
    next = 0;
    const name = tokens[next++] ?? "";
    if (!/^[a-z_]/.test(name) || !take("=")) throw new FormulaError(`each part reads "name = formula", unlike "${tidy(tokens)}"`);
    if (name.length > NAME_LENGTH) throw new FormulaError(`a name takes ${NAME_LENGTH} characters at most, unlike ${name.slice(0, 24)}`);
    const node = anything();
    if (peek() !== undefined) throw new FormulaError(`${JSON.stringify(peek())} is out of place in "${tidy(tokens)}"`);
    statements.push({ name, text: tidy(tokens.slice(2)), node });
  }
  return statements;
}

/** One node ready to run: `step(i)` writes its value on bar `i`, from the bars up to it alone, so a live bar can be written again. */
interface Built {
  out: Series;
  /** Undefined for a condition. */
  measure: Measure | undefined;
  settles: number;
}

type Num = Built & { measure: Measure };

/** What a named number is compared with, which says what it is: a price level, a threshold of an index, or a mere factor. */
type Use = "price" | "other" | "factor";

function build(statements: Statement[], bars: Bar[]) {
  const steps: ((i: number) => void)[] = [];
  const known = new Map<string, Built>();
  const uses = new Map<Built, Set<Use>>();
  let windows = 0;

  const add = <M extends Measure | undefined>(measure: M, settles: number, value: (i: number, out: Series) => number) => {
    const out: Series = [];
    steps.push((i) => {
      out[i] = value(i, out);
    });
    return { out, measure, settles };
  };
  /** A condition on values: no answer where one of them is missing. */
  const compare = (settles: number, of: Series[], back: number, holds: (i: number) => boolean) =>
    add(undefined, settles, (i) => {
      for (const x of of) for (let k = i - back; k <= i; k++) if (Number.isNaN(at(x, k))) return Number.NaN;
      return holds(i) ? 1 : 0;
    });
  /** Wilder's average of a value of its own. */
  const wilder = (n: number, value: (i: number) => number): Series => {
    const raw = add(OTHER, 0, value).out;
    return add(OTHER, 0, (i, out) => smooth(raw, out, n, 1 / n, i)).out;
  };
  const number = (what: string, built: Built): Num => {
    if (!built.measure) throw new FormulaError(`${what} takes numbers, not a condition`);
    return built as Num;
  };
  const condition = (what: string, built: Built): Built => {
    if (built.measure) throw new FormulaError(`${what} takes a condition, such as close > open`);
    return built;
  };
  const length = (what: string, node: Node | undefined, least = 1): number => {
    const n = node && "number" in node ? node.number : Number.NaN;
    if (!Number.isInteger(n) || n < least || n > MAX_BARS)
      throw new FormulaError(`${what} takes a whole number of bars from ${least} to ${MAX_BARS}, written in figures`);
    windows += n;
    if (windows > MAX_WINDOWS) throw new FormulaError(`its windows add up to more than ${MAX_WINDOWS} bars`);
    return n;
  };
  const arity = (what: string, args: Node[], form: string, count: number) => {
    if (args.length !== count) throw new FormulaError(`${what} is written ${form}`);
  };
  /** Notes what each named number of a comparison is held against. */
  const against = (a: Num, b: Num) => {
    for (const [one, other] of [
      [a, b],
      [b, a],
    ] as const)
      if (!other.measure.fixed) uses.get(one)?.add(isPrice(other.measure) ? "price" : "other");
  };

  const make = (node: Node): Built => {
    if ("number" in node) return add(fixed(node.number), 0, () => node.number);
    if ("name" in node) {
      const read = own(SOURCES, node.name);
      if (read)
        return add(node.name === "volume" ? VOLUME : PRICE, 0, (i) => {
          const bar = bars[i];
          return bar ? read(bar) : Number.NaN;
        });
      const line = known.get(node.name);
      if (line) {
        uses.get(line)?.add("factor");
        return line;
      }
      if (FUNCTIONS.includes(node.name)) throw new FormulaError(`${node.name} is a function: write ${node.name}(...)`);
      throw new FormulaError(`${node.name} is not known: use ${Object.keys(SOURCES).join(", ")}, or a line named before it`);
    }
    const { call, args } = node;
    const averaging = own(AVERAGES, call);
    if (averaging) {
      arity(call, args, `${call}(close, 21)`, 2);
      const x = number(call, make(args[0] as Node));
      const n = length(call, args[1]);
      const measure = averaging.spread ? { ...x.measure, weight: 0 } : x.measure;
      return add(measure, x.settles + averaging.settles(n), (i, out) => averaging.value(x.out, n, i, out));
    }
    if (call === "rsi") {
      arity(call, args, "rsi(close, 14)", 2);
      const x = number(call, make(args[0] as Node));
      const n = length(call, args[1]);
      const move = (i: number) => at(x.out, i) - at(x.out, i - 1);
      const gains = wilder(n, (i) => Math.max(move(i), 0));
      const losses = wilder(n, (i) => Math.max(-move(i), 0));
      return add(OTHER, x.settles + 1 + 6 * n, (i) => (at(losses, i) === 0 ? 100 : 100 - 100 / (1 + at(gains, i) / at(losses, i))));
    }
    if (call === "atr") {
      arity(call, args, "atr(14)", 1);
      const n = length(call, args[0]);
      const range = wilder(n, (i) => {
        const bar = bars[i];
        const before = bars[i - 1]?.close ?? bar?.close ?? Number.NaN;
        return bar ? Math.max(bar.high, before) - Math.min(bar.low, before) : Number.NaN;
      });
      return { out: range, measure: GAP, settles: 1 + 6 * n };
    }
    if (call === "[]") {
      const x = make(args[0] as Node);
      const n = length("[...]", args[1], 0);
      return add(x.measure, x.settles + n, (i) => at(x.out, i - n));
    }
    if (call === "not") {
      const x = condition(call, make(args[0] as Node));
      return add(undefined, x.settles, (i) => 1 - at(x.out, i));
    }
    if (call === "abs") {
      arity(call, args, "abs(close - open)", 1);
      const x = number(call, make(args[0] as Node));
      return add({ ...x.measure, weight: Math.abs(x.measure.weight) }, x.settles, (i) => Math.abs(at(x.out, i)));
    }
    if (call === "max" || call === "min") {
      if (args.length < 2) throw new FormulaError(`${call} takes two values or more`);
      const xs = args.map((arg) => number(call, make(arg)));
      const pick = call === "max" ? Math.max : Math.min;
      return add(
        extremeOf(
          xs.map((x) => x.measure),
          pick,
        ),
        Math.max(...xs.map((x) => x.settles)),
        (i) => pick(...xs.map((x) => at(x.out, i))),
      );
    }
    if (call === "crossover" || call === "crossunder") arity(call, args, `${call}(fast, slow)`, 2);
    if (args.length !== 2) throw new FormulaError(`${call} is not a function: use ${FUNCTIONS.join(", ")}`);
    const [a, b] = args.map(make) as [Built, Built];
    const settles = Math.max(a.settles, b.settles);
    if (call === "and" || call === "or") {
      condition(call, a);
      condition(call, b);
      // One side alone can settle it: false for `and`, true for `or`.
      const decides = call === "and" ? 0 : 1;
      return add(undefined, settles, (i) => {
        const [x, y] = [at(a.out, i), at(b.out, i)];
        return x === decides || y === decides ? decides : x * y;
      });
    }
    const [x, y] = [number(call, a), number(call, b)];
    if (call === "crossover" || call === "crossunder") {
      against(x, y);
      const [up, down] = call === "crossover" ? [x.out, y.out] : [y.out, x.out];
      return compare(settles + 1, [up, down], 1, (i) => at(up, i - 1) <= at(down, i - 1) && at(up, i) > at(down, i));
    }
    const holds = own(COMPARISONS, call);
    if (holds) {
      against(x, y);
      return compare(settles, [x.out, y.out], 0, (i) => holds(at(x.out, i), at(y.out, i)));
    }
    const compute = own(ARITHMETIC, call);
    if (compute) return add(combine(call, x.measure, y.measure, compute), settles, (i) => compute(at(x.out, i), at(y.out, i)));
    throw new FormulaError(`${call} is not a function: use ${FUNCTIONS.join(", ")}`);
  };

  const lines: (Statement & { built: Num })[] = [];
  const rules: { entry?: Statement & Built; exit?: Statement & Built } = {};
  for (const statement of statements) {
    const { name, node } = statement;
    if (name === "entry" || name === "exit") {
      if (rules[name]) throw new FormulaError(`${name} is written twice`);
      rules[name] = { ...statement, ...condition(name, make(node)) };
      continue;
    }
    if (WORDS.has(name)) throw new FormulaError(`${name} is a word of the language: name this line otherwise`);
    if (known.has(name)) throw new FormulaError(`${name} is written twice`);
    const built = make(node);
    known.set(name, built);
    if (!built.measure) continue;
    if (built.measure.fixed && !uses.has(built)) uses.set(built, new Set());
    lines.push({ ...statement, built: built as Num });
  }
  return { steps, lines, rules, uses, names: known.size };
}

/** What `a` and `b` give, added, taken away, multiplied or divided. */
function combine(call: string, a: Measure, b: Measure, compute: (a: number, b: number) => number): Measure {
  if (a.fixed && b.fixed) return fixed(compute(a.weight, b.weight));
  if (call === "*") return measured(a.price + b.price, a.volume + b.volume, a.weight * b.weight);
  if (call === "/") return measured(a.price - b.price, a.volume - b.volume, a.weight / b.weight);
  if (a.price === b.price && a.volume === b.volume) return measured(a.price, a.volume, compute(a.weight, b.weight));
  // Beside a price or a volume, a plain number shifts the value and leaves what it measures.
  if (b.fixed) return a;
  if (a.fixed) return call === "-" ? { ...b, weight: -b.weight } : b;
  return OTHER;
}

/** What the largest or the smallest of several values measures: theirs when they share it, plain numbers aside. */
function extremeOf(all: Measure[], pick: (...weights: number[]) => number): Measure {
  const [first, ...rest] = all.filter((one) => !one.fixed);
  if (!first) return fixed(pick(...all.map((one) => one.weight)));
  if (rest.some((one) => one.price !== first.price || one.volume !== first.volume)) return OTHER;
  return { ...first, weight: pick(first.weight, ...rest.map((one) => one.weight)) };
}

/** A line as the indicator names it, and whether it can be drawn where the indicator goes. */
export interface Line {
  name: string;
  text: string;
  drawn: boolean;
  /** A plain number, the same on every bar. */
  fixed: boolean;
}

export interface Moment {
  /** One value per line, in their order, NaN before it has one. */
  values: number[];
  /** Whether the rule acts on this bar, once every average has settled: an entry counts while out and an exit while in, and an entry
   *  that no exit follows counts each time it comes true. */
  entry: boolean;
  exit: boolean;
}

export interface Formula {
  /** The whole formula on one tidy line, which parses to itself. */
  text: string;
  lines: Line[];
  entry: string | undefined;
  exit: string | undefined;
  /** On the candles, or in a pane of its own when no line is a price. */
  overlay: boolean;
  /** Bars before its signals count. */
  settles: number;
  /** Bars before its lines and its signals all stand: the history to read ahead of the first bar shown. */
  depth: number;
  /** A fresh run. `at(i, bar)` reads bars in order, and the last one again as it changes live. */
  start(): { at(i: number, bar: Bar): Moment };
}

export function parseFormula(source: string): Formula {
  const statements = parse(source);
  if (statements.length === 0) throw new FormulaError("the formula is empty");
  // The tidy text is what a link carries, and it can be longer than the source, whose spaces are free.
  const text = statements.map((statement) => `${statement.name} = ${statement.text}`).join("; ");
  if (text.length > FORMULA_LENGTH) throw tooLong(text.length);
  const { lines, rules, uses, names } = build(statements, []);
  if (rules.exit && !rules.entry) throw new FormulaError("an exit needs an entry");
  if (lines.length === 0 && !rules.entry) throw new FormulaError("it draws nothing: name a line or an entry");
  if (names > MAX_LINES) throw new FormulaError(`it takes ${MAX_LINES} names at most, got ${names}`);
  const overlay = lines.some(({ built }) => isPrice(built.measure)) || lines.every(({ built }) => built.measure.fixed);
  const besideIndex = lines.some(({ built }) => !built.measure.fixed && !isPrice(built.measure));
  /** A named number is drawn as a level: held against what is drawn there or, when no rule holds it against anything, beside prices alone. */
  const drawn = (built: Num): boolean => {
    if (!built.measure.fixed) return !overlay || isPrice(built.measure);
    const seen = uses.get(built);
    return seen?.size ? seen.has(overlay ? "price" : "other") : !(overlay && besideIndex);
  };
  const settles = Math.max(rules.entry?.settles ?? 0, rules.exit?.settles ?? 0);
  return {
    text,
    lines: lines.map((line) => ({ name: line.name, text: line.text, drawn: drawn(line.built), fixed: line.built.measure.fixed })),
    entry: rules.entry?.text,
    exit: rules.exit?.text,
    overlay,
    settles,
    depth: Math.max(settles, ...lines.map(({ built }) => built.settles)),
    start() {
      const bars: Bar[] = [];
      const run = build(statements, bars);
      const inside: boolean[] = [];
      const { entry, exit } = run.rules;
      return {
        at(i, bar) {
          bars[i] = bar;
          for (const step of run.steps) step(i);
          const was = inside[i - 1] ?? false;
          const fires = (rule: Built | undefined) => i >= settles && rule !== undefined && at(rule.out, i) === 1;
          const enters = exit ? !was && fires(entry) : i > 0 && fires(entry) && at(entry?.out ?? [], i - 1) !== 1;
          const leaves = was && fires(exit);
          inside[i] = enters || (was && !leaves);
          return { values: run.lines.map((line) => at(line.built.out, i)), entry: enters, exit: leaves };
        },
      };
    },
  };
}
