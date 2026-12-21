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
export const MAX_LINES = 8;
export const MAX_BARS = 500;
/** All the windows of a formula together, since each one is read again on each bar. */
const MAX_WINDOWS = 3000;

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

/** What a value measures, which decides where it can be drawn: only a price sits on the candles' scale. */
type Scale = "price" | "gap" | "constant" | "other" | "signal";

/** One value per bar, NaN where there is none yet; a signal is 1 or 0. */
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
  scale?: Scale;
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
    scale: "gap",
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
  "/": (a, b) => a / b,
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

/** Splits the text into statements and reads each one, by precedence: or, and, not, comparison, sum, product, sign, [bars ago]. */
function parse(source: string): Statement[] {
  if (source.length > FORMULA_LENGTH) throw new FormulaError(`the text takes ${FORMULA_LENGTH} characters at most, got ${source.length}`);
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
    const node = anything();
    if (peek() !== undefined) throw new FormulaError(`${JSON.stringify(peek())} is out of place in "${tidy(tokens)}"`);
    statements.push({ name, text: tidy(tokens.slice(2)), node });
  }
  return statements;
}

/** One node ready to run: `step(i)` writes its value on bar `i`, from the bars up to it alone, so a live bar can be written again. */
interface Built {
  out: Series;
  scale: Scale;
  settles: number;
}

const measured = (scale: Scale) => scale === "price" || scale === "gap";

function build(statements: Statement[], bars: Bar[]) {
  const steps: ((i: number) => void)[] = [];
  const known = new Map<string, Built>();
  let windows = 0;

  const add = (scale: Scale, settles: number, value: (i: number, out: Series) => number): Built => {
    const out: Series = [];
    steps.push((i) => {
      out[i] = value(i, out);
    });
    return { out, scale, settles };
  };
  const signal = (settles: number, holds: (i: number) => boolean) => add("signal", settles, (i) => (holds(i) ? 1 : 0));
  /** Wilder's average of a value of its own. */
  const wilder = (n: number, value: (i: number) => number): Series => {
    const raw = add("other", 0, value).out;
    return add("other", 0, (i, out) => smooth(raw, out, n, 1 / n, i)).out;
  };
  const number = (what: string, built: Built): Built => {
    if (built.scale === "signal") throw new FormulaError(`${what} takes numbers, not a condition`);
    return built;
  };
  const condition = (what: string, built: Built): Built => {
    if (built.scale !== "signal") throw new FormulaError(`${what} takes a condition, such as close > open`);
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

  const make = (node: Node): Built => {
    if ("number" in node) return add("constant", 0, () => node.number);
    if ("name" in node) {
      const read = own(SOURCES, node.name);
      if (read)
        return add(node.name === "volume" ? "other" : "price", 0, (i) => {
          const bar = bars[i];
          return bar ? read(bar) : Number.NaN;
        });
      const line = known.get(node.name);
      if (line) return line;
      if (FUNCTIONS.includes(node.name)) throw new FormulaError(`${node.name} is a function: write ${node.name}(...)`);
      throw new FormulaError(`${node.name} is not known: use ${Object.keys(SOURCES).join(", ")}, or a line named before it`);
    }
    const { call, args } = node;
    const averaging = own(AVERAGES, call);
    if (averaging) {
      arity(call, args, `${call}(close, 21)`, 2);
      const x = number(call, make(args[0] as Node));
      const n = length(call, args[1]);
      const scale = x.scale === "price" && averaging.scale ? averaging.scale : x.scale;
      return add(scale, x.settles + averaging.settles(n), (i, out) => averaging.value(x.out, n, i, out));
    }
    if (call === "rsi") {
      arity(call, args, "rsi(close, 14)", 2);
      const x = number(call, make(args[0] as Node));
      const n = length(call, args[1]);
      const move = (i: number) => at(x.out, i) - at(x.out, i - 1);
      const gains = wilder(n, (i) => Math.max(move(i), 0));
      const losses = wilder(n, (i) => Math.max(-move(i), 0));
      return add("other", x.settles + 1 + 6 * n, (i) => (at(losses, i) === 0 ? 100 : 100 - 100 / (1 + at(gains, i) / at(losses, i))));
    }
    if (call === "atr") {
      arity(call, args, "atr(14)", 1);
      const n = length(call, args[0]);
      const range = wilder(n, (i) => {
        const bar = bars[i];
        const before = bars[i - 1]?.close ?? bar?.close ?? Number.NaN;
        return bar ? Math.max(bar.high, before) - Math.min(bar.low, before) : Number.NaN;
      });
      return { out: range, scale: "gap", settles: 1 + 6 * n };
    }
    if (call === "[]") {
      const x = make(args[0] as Node);
      const n = length("[...]", args[1], 0);
      return add(x.scale, x.settles + n, (i) => at(x.out, i - n));
    }
    if (call === "not") {
      const x = condition(call, make(args[0] as Node));
      return signal(x.settles, (i) => at(x.out, i) === 0);
    }
    if (call === "abs") {
      arity(call, args, "abs(close - open)", 1);
      const x = number(call, make(args[0] as Node));
      return add(x.scale, x.settles, (i) => Math.abs(at(x.out, i)));
    }
    if (call === "max" || call === "min") {
      if (args.length < 2) throw new FormulaError(`${call} takes two values or more`);
      const xs = args.map((arg) => number(call, make(arg)));
      const scale = xs.find((x) => measured(x.scale))?.scale ?? (xs.every((x) => x.scale === "constant") ? "constant" : "other");
      const pick = call === "max" ? Math.max : Math.min;
      return add(scale, Math.max(...xs.map((x) => x.settles)), (i) => pick(...xs.map((x) => at(x.out, i))));
    }
    if (args.length !== 2) throw new FormulaError(`${call} is not a function: use ${FUNCTIONS.join(", ")}`);
    const [a, b] = args.map(make) as [Built, Built];
    const settles = Math.max(a.settles, b.settles);
    if (call === "and" || call === "or") {
      condition(call, a);
      condition(call, b);
      return signal(settles, call === "and" ? (i) => at(a.out, i) + at(b.out, i) === 2 : (i) => at(a.out, i) + at(b.out, i) > 0);
    }
    number(call, a);
    number(call, b);
    if (call === "crossover" || call === "crossunder") {
      const [x, y] = call === "crossover" ? [a.out, b.out] : [b.out, a.out];
      return signal(settles + 1, (i) => at(x, i - 1) <= at(y, i - 1) && at(x, i) > at(y, i));
    }
    const compare = own(COMPARISONS, call);
    if (compare) return signal(settles, (i) => compare(at(a.out, i), at(b.out, i)));
    const compute = own(ARITHMETIC, call);
    if (compute) return add(resultScale(call, a.scale, b.scale), settles, (i) => compute(at(a.out, i), at(b.out, i)));
    throw new FormulaError(`${call} is not a function: use ${FUNCTIONS.join(", ")}`);
  };

  const lines: (Statement & Built)[] = [];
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
    if (built.scale !== "signal") lines.push({ ...statement, ...built });
  }
  return { steps, lines, rules };
}

function resultScale(call: string, a: Scale, b: Scale): Scale {
  if (call === "*") return a === "constant" ? b : b === "constant" ? a : "other";
  if (call === "/") return b === "constant" ? a : "other";
  if (a === "other" || b === "other") return "other";
  if (a === "price" && b === "price") return call === "-" ? "gap" : "price";
  return a === "price" || b === "price" ? "price" : a === "constant" ? b : a;
}

/** A line as the indicator names it, and whether it can be drawn where the indicator goes. */
export interface Line {
  name: string;
  text: string;
  drawn: boolean;
}

export interface Moment {
  /** One value per line, in their order, NaN before it has one. */
  values: number[];
  /** Whether the rule enters or leaves on this bar: an entry counts while out, an exit while in, both once every average has settled. */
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
  /** A fresh run. `at(i, bar)` reads bars in order, and the last one again as it changes live. */
  start(): { at(i: number, bar: Bar): Moment };
}

export function parseFormula(source: string): Formula {
  const statements = parse(source);
  if (statements.length === 0) throw new FormulaError("the formula is empty");
  const { lines, rules } = build(statements, []);
  if (rules.exit && !rules.entry) throw new FormulaError("an exit needs an entry");
  if (lines.length === 0 && !rules.entry) throw new FormulaError("it draws nothing: name a line or an entry");
  if (lines.length > MAX_LINES) throw new FormulaError(`it takes ${MAX_LINES} lines at most, got ${lines.length}`);
  const overlay = lines.some((line) => line.scale === "price") || lines.every((line) => line.scale === "constant");
  const settles = Math.max(rules.entry?.settles ?? 0, rules.exit?.settles ?? 0);
  return {
    text: statements.map(({ name, text }) => `${name} = ${text}`).join("; "),
    lines: lines.map(({ name, text, scale }) => ({ name, text, drawn: !overlay || scale === "price" || scale === "constant" })),
    entry: rules.entry?.text,
    exit: rules.exit?.text,
    overlay,
    settles,
    start() {
      const bars: Bar[] = [];
      const run = build(statements, bars);
      const inside: boolean[] = [];
      return {
        at(i, bar) {
          bars[i] = bar;
          for (const step of run.steps) step(i);
          const was = inside[i - 1] ?? false;
          const fires = (rule: Built | undefined) => i >= settles && rule !== undefined && at(rule.out, i) === 1;
          const entry = !was && fires(run.rules.entry);
          const exit = was && fires(run.rules.exit);
          inside[i] = entry || (was && !exit);
          return { values: run.lines.map((line) => at(line.out, i)), entry, exit };
        },
      };
    },
  };
}
