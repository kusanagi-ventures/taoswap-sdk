import { z } from "zod";
import { type ApiOperation, matchOperation, type OpenApiDocument, type ResponseField, responseFields } from "./catalog.ts";
import {
  amount,
  type Candle,
  type ComputedTool,
  cutAt,
  DAY,
  ensureAbout,
  type Reads,
  Refused,
  readCandles,
  refusingMissingSubnet,
  round,
  rowsWithin,
  signed,
  stamp,
  type ToolContext,
  WIDTHS,
} from "./computed.ts";
import { ellipsis } from "./json.ts";
import { capChainText, pick, read, UNTRUSTED } from "./shape.ts";

/** One figure of the glossary docs.taoswap.org publishes, as scripts/glossary.mjs copies it. */
export interface GlossaryEntry {
  name: string;
  page: string;
  definition: string;
  formula: string;
  /** Why the figure can differ from other explorers', and what to know before reading it. */
  notes?: string;
  /** The API request and field behind it, in the docs' words. */
  source?: string;
  request?: string;
  fields?: string[];
}

const SUBNET = "/v2/subnets/{netuid}/";
const API = "https://api.taoswap.org";
const SUBNETS_URL = `${API}/v2/subnets/`;
/** Blocks of a subnet's answer that it can leave out, and those it adds only when asked. */
const OPTIONAL = ["neurons", "conviction", "hyperparameters"];
const LISTS = /^(?:neurons|delegators)(?:$|_|\[)/;

/** What the pages of taoswap.org, or people, call a figure that the glossary and the API write otherwise, or write of several. */
const ALIASES: Record<string, string> = {
  "% tao on root": "% TAO in subnets / on root / in wallets",
  "alpha in pool": "In Pool (τ) / (α)",
  "alpha price": "Price (τ)",
  "alpha price in tao": "Price (τ)",
  "alpha price usd": "Price ($)",
  "alpha staked": "Stake (α)",
  depth: "Depth ±2% / ±5%",
  "ema price": "Moving Price",
  emission: "Emission %",
  emissions: "Emission %",
  "fully diluted valuation": "FDV",
  liquidity: "Depth ±2% / ±5%",
  mcap: "Market Cap",
  "miner burn": "Burn",
  "miners incentive burn": "Burn",
  "move price": "Depth ±2% / ±5%",
  "move price 2%": "Depth ±2% / ±5%",
  "move price 5%": "Depth ±2% / ±5%",
  "pool reserves": "In Pool (τ) / (α)",
  price: "Price (τ)",
  "price change": "1H / 24H / 7D / 30D / 90D %",
  "tao in pool": "In Pool (τ) / (α)",
  "tao price": "TAO price change (1D / 7D / 30D / 1Y)",
  "tao price usd": "TAO price change (1D / 7D / 30D / 1Y)",
  "tao supply": "TAO issuance",
  "total burned": "Burned",
  "total issuance": "TAO issuance",
  "total supply": "Supply",
  "value (τ)": "Value (τ) / Share",
  volume: "Volume 24H",
};

const FILLER = new Set("a an and current currently does for in is its mean now of on one s sn subnet the this to today what".split(" "));
/** What figures are about, or words that many share: such words alone name a figure only when they are all of its name. */
const COMMON = new Set(
  "active alpha basket chain claim cost miner move net paid performance rate received root share shares staking tao total trades validator value wallet wallets weight".split(
    " ",
  ),
);

/**
 * The words of a name, its windows and percents with them, whoever writes it: "Depth up 5%" and `depth_up_5pct`, "24H" and `h_24`.
 * A price in TAO is no price of TAO, so `(τ)` and "in TAO" are one word of their own. The number of a subnet is none.
 */
const words = (name: string): string[] => {
  const all =
    name
      .toLowerCase()
      .replace(/[_.]/g, " ")
      .replace(/\b(?:sn|subnet|netuid) ?#?\d+\b/g, " ")
      .replace(/\((?:τ|tao)\)|\bin (?:τ|tao\b)/g, " intao ")
      .replace(/τ/g, " tao ")
      .replace(/α/g, " alpha ")
      .replace(/\$|\bdollars?\b/g, " usd ")
      .replace(/%|pct/g, " pct ")
      .replace(/\b([hd]) (\d+)\b/g, "$2$1")
      .match(/\d+[a-z]*|[a-z]+/g) ?? [];
  return [...new Set(all.filter((word) => !FILLER.has(word)))];
};

const plain = (name: string): string => name.trim().toLowerCase();
/** A name as the API writes its fields: "staked TAO" is `staked_tao`. */
const asField = (name: string): string => plain(name).replace(/[\s-]+/g, "_");
const last = (path: string): string => path.split(".").at(-1) as string;
/** A field by its path, and by its last word unless that is a unit or a window, such as `tao` or `7d`. */
const namesOf = (path: string): string[] => (/(?:^|\.)(?:tao|alpha|usd|\d+[a-z])$/.test(path) ? [path] : [path, last(path)]);
/** A field's path as a person writes it, the marks of its arrays left out. */
const bare = (path: string): string => path.replace(/\[\]/g, "");

const shared = (a: string[], b: string[]): number =>
  a.length === 0 || b.length === 0 ? 0 : (2 * a.filter((word) => b.includes(word)).length) / (a.length + b.length);
const unitless = (all: string[]): string[] => all.filter((word) => word !== "intao" && word !== "usd");
/** How much of two names is the same words, from 0 to 1. A unit in common brings no two figures closer. */
const likeness = (a: string[], b: string[]): number => Math.min(shared(a, b), shared(unitless(a), unitless(b)));
const sameWords = (a: string[], b: string[]): boolean => a.length > 0 && a.toSorted().join() === b.toSorted().join();

/** A figure's name without its parentheses, which hold what sets it apart, such as (basket). */
const shortName = (name: string): string => name.replace(/ *\([^)]*\)/g, "");

const UNITS = new Set(["alpha", "intao", "pct", "rao", "tao", "usd"]);
/** Whether a figure called `name` is the field itself, unit aside: Credited flow is `flow_credited_tao`. */
const isNamedBy = (name: string, field: string): boolean => {
  const all = words(last(field));
  return [all, all.filter((word) => !UNITS.has(word))].some((one) => sameWords(words(name), one));
};

/** A field of the API, and the operation that serves it. */
interface Use {
  operation: string;
  field: ResponseField;
}

interface Figure {
  title: string;
  /** The glossary's name, whole then in parts: none for a field of the API. */
  names: string[];
  /** The fields it answers for, as people write them. */
  paths: string[];
  /** Those it only reads, which answer for themselves. */
  reads: string[];
  /** What a question in words is compared with. */
  spoken: string[];
  entry?: GlossaryEntry;
  /** The fields behind it, with what the schema says of each. */
  uses: Use[];
}

const catalogs = new WeakMap<GlossaryEntry[], WeakMap<ApiOperation[], Figure[]>>();

/** The glossary's figures, then the fields of a subnet, then those of its lists and of the other stable operations. */
function figuresOf(glossary: GlossaryEntry[], { schema, operations }: Pick<ToolContext, "schema" | "operations">): Figure[] {
  const byOperations = catalogs.get(glossary) ?? new WeakMap<ApiOperation[], Figure[]>();
  catalogs.set(glossary, byOperations);
  const kept = byOperations.get(operations);
  if (kept) return kept;
  const served = subnetFields(schema, operations);
  const figures: Figure[] = glossary.map((entry) => {
    const name = shortName(entry.name);
    // A whole block, such as `hyperparameters`, names no figure of its own.
    const fields = (entry.fields ?? []).filter((field) => !OPTIONAL.includes(field));
    const parts = name.split("/").map((part) => part.trim());
    const names = [entry.name, ...parts.filter(Boolean)];
    const paths = (fields.length === 1 ? fields : fields.filter((field) => isNamedBy(name, field))).flatMap(namesOf);
    return {
      title: entry.name,
      names,
      paths,
      reads: fields.flatMap(namesOf),
      // A field's words can mean the network's figure or a subnet's: said without a word more, a subnet's.
      spoken: entry.request === SUBNETS_URL ? [...names, ...paths] : names,
      entry,
      uses: usesOf(entry, served, schema, operations),
    };
  });
  const ofSubnet = served.map((field) => ({
    title: field.path,
    names: [],
    paths: namesOf(field.path),
    reads: [],
    spoken: namesOf(field.path),
    uses: [{ operation: SUBNET, field }],
  }));
  const known = new Set(ofSubnet.flatMap((figure) => figure.paths));
  const elsewhere = new Map<string, Figure>();
  for (const operation of operations) {
    if (!operation.stable) continue;
    for (const field of responseFields(schema, operation)) {
      const paths = namesOf(bare(field.path));
      const title = paths.at(-1) as string;
      if (known.has(title)) continue;
      const figure = elsewhere.get(title) ?? { title, names: [], paths: [], reads: [], spoken: [], uses: [] };
      elsewhere.set(title, figure);
      figure.paths.push(...paths);
      figure.spoken.push(...paths);
      // One name can mean two things: each description comes with the request it holds for.
      if (!figure.uses.some((use) => use.field.description === field.description)) figure.uses.push({ operation: operation.path, field });
    }
  }
  figures.push(...ofSubnet, ...elsewhere.values());
  byOperations.set(operations, figures);
  return figures;
}

/** The fields a glossary figure reads, as the schema describes them: a subnet's own where its answer holds them. */
function usesOf(entry: GlossaryEntry, served: ResponseField[], schema: OpenApiDocument, operations: ApiOperation[]): Use[] {
  const path = entry.request === SUBNETS_URL ? SUBNET : (entry.request?.replace(API, "").split("?")[0] ?? "");
  // The docs write under /v1 some requests that the schema lists without it.
  const operation =
    operations.find((one) => one.path === path || one.path === path.replace(/^\/v1/, "")) ?? matchOperation(operations, path);
  if (!operation) return [];
  const candidates = operation.path === SUBNET ? served : responseFields(schema, operation);
  return (entry.fields ?? []).flatMap((name) => {
    const field = candidates.find((one) => bare(one.path) === name) ?? candidates.find((one) => bare(one.path).endsWith(`.${name}`));
    return field ? [{ operation: operation.path, field }] : [];
  });
}

/** What one subnet's answer says of it, its lists of neurons and delegators left out. */
const subnetFields = (schema: OpenApiDocument, operations: ApiOperation[]): ResponseField[] => {
  const operation = operations.find((candidate) => candidate.path === SUBNET);
  return operation ? responseFields(schema, operation).filter((field) => !LISTS.test(field.path) && !field.path.includes("[]")) : [];
};

const WHOLE = 5;
const FIELD = 2;

/** The figures called `asked`, best first: by a whole name, an alias, a part of a name, a field, then the most words in common. */
function find(asked: string, figures: Figure[]): { figure: Figure; score: number }[] {
  const wanted = words(asked);
  const isAsked = (name: string) => plain(name) === plain(asked);
  const isField = (path: string) => plain(path) === asField(asked);
  const alias = ALIASES[plain(asked)];
  const worded = Object.keys(ALIASES).find((name) => sameWords(words(name), wanted));
  const scoreOf = ({ title, names, paths, reads, spoken }: Figure): number => {
    if (names.slice(0, 1).some(isAsked)) return WHOLE;
    if (title === alias) return 4;
    if (names.some(isAsked)) return 3;
    if (paths.some(isAsked)) return FIELD;
    if (worded !== undefined && title === ALIASES[worded]) return 1.5;
    if (spoken.some(isField)) return 1.2;
    if (reads.some(isAsked)) return 1;
    // One figure of the glossary covers every window of a family: asked for one of them, it comes before the field.
    const known = wanted.some((word) => /^\d/.test(word)) ? [...spoken, ...reads] : spoken;
    return Math.max(0, ...known.map((name) => likeness(wanted, words(name))));
  };
  return figures
    .map((figure) => ({ figure, score: scoreOf(figure) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
}

/**
 * The best figure when it is surely the one asked. The glossary's can be named loosely: by most of its words, or by words it all holds
 * when no other figure is as close. A field of the API takes all its words, since many differ by one.
 */
function sure(asked: string, found: { figure: Figure; score: number }[]): Figure | undefined {
  const [best] = found;
  const wanted = words(asked);
  if (!best) return undefined;
  if (wanted.length > 0 && wanted.every((word) => COMMON.has(word))) {
    const least = asked.includes("_") ? FIELD : wanted.length > 1 ? 1 : WHOLE;
    return best.score >= least ? best.figure : undefined;
  }
  if (best.score >= (best.figure.entry ? 0.8 : 1)) return best.figure;
  const holds = best.figure.names.some((name) => wanted.every((word) => words(name).includes(word)));
  return best.score >= 0.6 && holds && besides(best.figure, found)[0]?.score !== best.score ? best.figure : undefined;
}

/** The other figures found, the field that `figure` is left out. */
const besides = (figure: Figure, found: { figure: Figure; score: number }[]) =>
  found.filter((one) => one.figure !== figure && !figure.paths.includes(one.figure.title));

const value = z.union([z.number(), z.string(), z.boolean(), z.null(), z.array(z.unknown()), z.record(z.string(), z.unknown())]);

export const explainMetric: ComputedTool = {
  name: "explain_metric",
  title: "Explain a figure",
  operations: [SUBNET],
  description:
    "What a figure shown on taoswap.org or served by the API means: its definition, its exact formula, why it can differ from other explorers, and the API request and fields behind it with their units; with netuid, that subnet's values too. Takes the name in English as the site or the API writes it, such as Market cap, FDV, Depth, Root Proportion, Conviction or moving_price. The words come from the glossary of docs.taoswap.org, whose page it cites, and from the API's schema for a field the glossary leaves out.",
  input: z.strictObject({
    metric: z.string().min(1).max(120).describe("The figure's name in English, or its API field, such as FDV or moving_price."),
    netuid: z.number().int().min(0).max(65535).optional().describe("Add this subnet's values of the figure; 0 is root."),
  }),
  output: z.object({
    metric: z.string(),
    page: z.string().optional(),
    definition: z.string(),
    formula: z.string().optional(),
    notes: z.string().optional(),
    source: z.string().optional(),
    fields: z.array(z.object({ name: z.string(), operation: z.string(), description: z.string(), value: value.optional() })),
    fields_left_out: z.array(z.string()).optional(),
    same_name: z.array(z.object({ name: z.string(), operation: z.string(), description: z.string() })).optional(),
    netuid: z.number().optional(),
    values_url: z.string().optional(),
    note: z.string().optional(),
    similar: z.array(z.string()),
  }),
  async run(args, context) {
    const { metric, netuid } = args as { metric: string; netuid?: number };
    const { client, signal, schema, operations } = context;
    const room = Math.floor(context.maxChars / 4);
    const glossary = context.glossary();
    const found = find(metric, figuresOf(glossary, context));
    const isAsked = (field: ResponseField) => namesOf(bare(field.path)).some((name) => plain(name) === asField(metric));
    const served = subnetFields(schema, operations);
    /** Where a subnet's own answer holds a figure: the glossary reads some elsewhere, for the whole network, that it holds too. */
    const ownOf = ({ entry, title, uses }: Figure): Use[] =>
      entry && entry.request !== SUBNETS_URL
        ? served.filter((field) => isNamedBy(title, field.path)).map((field) => ({ operation: SUBNET, field }))
        : uses.filter((use) => use.operation === SUBNET && !use.field.path.includes("[]"));
    const named = sure(metric, found);
    // One name can be a validator's figure and a subnet's field: a netuid says which.
    const asked = named && netuid !== undefined && ownOf(named).length === 0 ? served.find(isAsked) : undefined;
    const figure = (asked && found.find((one) => ownOf(one.figure).some(({ field }) => field.path === asked.path))?.figure) ?? named;
    const names = (list: { figure: Figure }[]) => [...new Set(list.map((one) => one.figure.title))];
    if (!figure) {
      const close = names(found.slice(0, 8));
      const start = `No figure is surely the one called ${JSON.stringify(metric)}. `;
      const end = " list_api_operations, given a path, describes every field of the API.";
      const known = close.length
        ? `The closest: ${close.join("; ")}.`
        : `The glossary covers: ${glossary.map((one) => one.name).join("; ")}.`;
      throw new Refused(`${start}${ellipsis(known, context.maxChars - start.length - end.length)}${end}`);
    }
    const { entry, uses } = figure;
    const own = ownOf(figure);
    // The field asked comes first: a short answer keeps it.
    const first = ({ field }: Use) => Number(isAsked(field) || sameWords(words(last(field.path)), words(metric)));
    const all = (netuid !== undefined && own.length ? own : uses).toSorted((a, b) => first(b) - first(a));
    const described = all.slice(0, rowsWithin(context.maxChars, SHOWN.fields));
    // A field of that very name can measure something else than the glossary's figure.
    const homonym =
      entry && found.find((one) => !one.figure.entry && one.figure.paths.some((path) => plain(path) === asField(metric)))?.figure;
    const isListed = (use: Use) =>
      uses.some((one) => one.operation === use.operation && one.field.path === use.field.path) ||
      own.some((one) => one.field.path === use.field.path);
    const homonyms = (homonym?.uses ?? []).filter((use) => !isListed(use));
    // A subnet's figure needs no operation beside it, unless its name is shared.
    const several = !entry && uses.length > 1;
    const from = (operation: string, before: string) => (operation === SUBNET && !several ? "" : `${before}${operation}`);

    let url: string | undefined;
    let row: unknown;
    let untrusted = false;
    if (netuid !== undefined && own.length > 0) {
      const omit = OPTIONAL.filter((block) => !own.some(({ field }) => field.path.split(".")[0] === block)).join(",");
      url = client.url(`/v2/subnets/${netuid}/`, { omit });
      const answer = await refusingMissingSubnet(netuid, url, () => client.request(`/v2/subnets/${netuid}/`, { omit }, { signal }));
      ensureAbout(netuid, read(answer.data, ["id"]), url);
      const capped = capChainText(
        pick(
          answer.data,
          own.map(({ field }) => field.path.split(".")),
        ),
      );
      row = capped.data;
      untrusted = capped.found;
    }
    const valued = described.map(({ operation, field: { path, description } }) => {
      const got = url ? read(row, path.split(".")) : undefined;
      const said = got === undefined ? "not in this answer" : JSON.stringify(got);
      const fits = said.length <= room;
      const shown = fits ? said : `${amount(said.length)} characters, too long here: read it there`;
      return { field: { name: bare(path), operation, description, ...(fits && got !== undefined ? { value: got } : {}) }, shown };
    });
    const fields = valued.map((one) => one.field);
    const similar = names(besides(figure, found).filter((one) => one.score >= 0.6)).slice(0, 5);
    const name = figure.title;
    const [use] = uses;
    const definition =
      entry?.definition ??
      (several
        ? `A name the API gives to ${uses.length} figures, ${described.length < uses.length ? `${described.length} of them` : "each"} described below with its operation.`
        : (use?.field.description ?? ""));
    const source = entry?.source ?? (use && !several ? `\`GET ${API}${use.operation}\`, response field \`${use.field.path}\`.` : undefined);
    const head = [`${name}: ${definition}`, ...(entry ? [`Formula: ${entry.formula}`] : [])];
    /**
     * All that follows the notes, with `others` under the figure and the rest of its fields and homonyms named as left out; the fields
     * give up `over` characters of their descriptions.
     */
    const after = (others: Use[], over = 0) => {
      const brief = (text: string) => ellipsis(text, Math.max(40, text.length - Math.ceil(over / valued.length)));
      const leftOut = [...all.slice(described.length), ...homonyms.slice(others.length)].map(
        ({ operation, field }) => `${bare(field.path)}${from(operation, " in ")}`,
      );
      const lines = [
        ...(source ? [`Source: ${source}`] : []),
        ...(url ? [`Subnet ${netuid}, GET ${url}:`, ...(untrusted ? [UNTRUSTED] : [])] : []),
        ...valued.map(({ field: { name: of, operation, description }, shown }) =>
          url ? `- ${of}: ${shown} (${brief(description)})` : `- ${of}${from(operation, ", in ")}: ${brief(description)}`,
        ),
        ...(others.length ? ["The API also gives that name to:"] : []),
        ...others.map(({ operation, field }) => `- ${bare(field.path)}, in ${operation}: ${field.description}`),
        ...(leftOut.length ? [`Left out, to stay under ${context.maxChars} characters: ${leftOut.join(", ")}.`] : []),
        ...(netuid !== undefined && !url ? ["No value here for one subnet: read it from the request above."] : []),
        ...(entry ? [`Page to cite: ${entry.page}`] : []),
        ...(similar.length ? [`See also: ${similar.join("; ")}.`] : []),
      ];
      return { others, leftOut, lines, room: context.maxChars - [...head, ...lines].join("\n").length - 1 };
    };
    const whole = after(homonyms.slice(0, rowsWithin(context.maxChars, SHOWN.homonyms)));
    const alone = whole.room >= 0 ? whole : after([]);
    const { others, leftOut, lines, room: left } = alone.room >= 0 ? alone : after([], -alone.room);
    // The notes, the longest part and the least needed, take the room that the rest leaves.
    const notes = entry?.notes && left > 0 ? ellipsis(entry.notes, left) : undefined;
    return {
      structured: {
        metric: name,
        ...(entry ? { page: entry.page, formula: entry.formula } : {}),
        definition,
        ...(notes ? { notes } : {}),
        ...(source ? { source } : {}),
        fields,
        ...(leftOut.length ? { fields_left_out: leftOut } : {}),
        ...(others.length
          ? { same_name: others.map(({ operation, field }) => ({ name: bare(field.path), operation, description: field.description })) }
          : {}),
        ...(url ? { netuid, values_url: url } : {}),
        ...(untrusted ? { note: UNTRUSTED } : {}),
        similar,
      },
      text: [...head, ...(notes ? [notes] : []), ...lines].join("\n"),
    };
  },
};

/** The widths a window can be read at, finest first, and the most candles of one that an explanation reads. */
const MOVE_WIDTHS = ["5", "15", "60", "240", "D"] as const;
const MOST_CANDLES = 200;
const LONGEST_DAYS = 200;
/** A trade counts as large from one part in this many of the window's volume, so there are never more of them than parts. */
const LARGE_PART = 50;
const TRADE_PAGES = 5;
const TRADES_A_PAGE = 200;
const SHOWN = { fields: 12, homonyms: 4, candles: 5, trades: 12, wallets: 5 };
const WHY =
  "The chain records who traded and how much, never why. A trade that makes most of a candle's volume explains that candle's move; one that only shares it does not: tell the user which it is, and that the reason is not known.";

/** Seconds since 1970 of an ISO date or instant, or of UNIX seconds; a date alone reads as its first second, or its last with `end`. */
function instant(name: string, text: string, end = false): number {
  const given = text.trim();
  if (/^\d{9,11}$/.test(given)) return Number(given);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(given);
  const zoned = /(?:z|[+-]\d{2}:?\d{2})$/i.test(given);
  const parsed = Date.parse(day || zoned ? given : `${given.replace(" ", "T")}Z`);
  if (Number.isNaN(parsed))
    throw new Refused(`${name} is an ISO date or instant, or UNIX seconds: got ${JSON.stringify(given.slice(0, 40))}.`);
  return Math.floor(parsed / 1000) + (day && end ? DAY : 0);
}

interface Trade {
  time: number;
  side: "buy" | "sell";
  rao: number;
  /** Whose stake the trade changed: on a transfer's buy, the wallet that received it and did nothing. */
  coldkey: string;
  transfer: boolean;
  /** The other subnet of a swap. */
  other: number | null;
}

interface Trades {
  url: string;
  /** The largest first. */
  trades: Trade[];
  /** Where the reading stopped short of the window's start: the time reached, and the cursor that reads on. */
  cut?: { at: number; before: string };
}

/** The window's trades of `least` rao or more. The API bounds them by whole days, so the hours are cut here. */
async function largeTrades({ client, signal }: Reads, netuid: number, from: number, to: number, least: number): Promise<Trades> {
  const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
  const query = {
    netuid,
    success: "true",
    date_from: day(from),
    date_to: day(to - 1 + DAY),
    min_value_rao: Math.max(1, least),
    page_size: TRADES_A_PAGE,
  } as const;
  const url = client.url("/trades/", query);
  const trades: Trade[] = [];
  let before: string | undefined;
  let oldest = Number.POSITIVE_INFINITY;
  for (let page = 0; page < TRADE_PAGES; page++) {
    const answer = await client.get("/trades/", { query: { ...query, ...(before ? { before } : {}) }, signal });
    ensureAbout(netuid, answer.filters.netuid, url);
    for (const row of answer.results) {
      if (!row.timestamp) continue;
      const time = Math.floor(Date.parse(row.timestamp) / 1000);
      oldest = Math.min(oldest, time);
      if (time < from || time >= to || (row.side !== "buy" && row.side !== "sell") || typeof row.tao_rao !== "number") continue;
      trades.push({
        time,
        side: row.side,
        rao: row.tao_rao,
        coldkey: row.coldkey ?? "unknown",
        transfer: row.operation === "transfer",
        other: row.counterparty_netuid ?? null,
      });
    }
    before = answer.pagination.next_before ?? undefined;
    if (!before || oldest < from) break;
  }
  const cut = before && oldest >= from ? { cut: { at: oldest, before } } : {};
  return { url, trades: trades.sort((a, b) => b.rao - a.rao), ...cut };
}

/** Who did what in a trade, with the subnet at its other end. */
function deed(row: { side: string; tao: number; coldkey: string; other_netuid?: number; transfer?: boolean }): string {
  const end = row.other_netuid === undefined ? "" : row.other_netuid === 0 ? "root" : `subnet ${row.other_netuid}`;
  const tao = `${amount(row.tao)} TAO`;
  const how = row.transfer ? "transferred" : "swapped";
  if (row.transfer && row.side === "buy") return `${tao} received from ${end} in a transfer, by ${row.coldkey}`;
  return `${row.side} of ${tao}${end ? `, ${how} ${row.side === "buy" ? "from" : "to"} ${end},` : ""} by ${row.coldkey}`;
}

const side = z.enum(["buy", "sell"]);

export const explainPriceMove: ComputedTool = {
  name: "explain_price_move",
  title: "Explain a price move",
  operations: ["/subnet-price-history/", SUBNET, "/trades/"],
  description: `Why a subnet's alpha price moved over a window, from its candles and its trades: the change, the candles that moved most with the largest trade in each and its share of the volume, the largest trades of ${100 / LARGE_PART}% of the window's volume or more, and the wallets behind them. The last 7 days by default, ${LONGEST_DAYS} days at most, read in whole candles; for one candle, pass its start and its end. States what the chain does not say: the reason.`,
  input: z.strictObject({
    netuid: z.number().int().min(1).max(65535).describe("The subnet, 1 or more: root has no price."),
    from: z
      .string()
      .max(40)
      .optional()
      .describe("Start: an ISO date or instant (UTC when it names no offset), or UNIX seconds. A week before `to` by default."),
    to: z.string().max(40).optional().describe("End, same formats; a date alone counts that whole day. Now by default."),
  }),
  output: z.object({
    netuid: z.number(),
    from: z.string(),
    to: z.string(),
    resolution: z.string(),
    price: z.object({
      open: z.number(),
      close: z.number(),
      change_percent: z.number(),
      high: z.number(),
      high_at: z.string(),
      low: z.number(),
      low_at: z.string(),
      unit: z.literal("TAO per alpha"),
    }),
    volume_tao: z.number(),
    candles: z.array(
      z.object({
        time: z.string(),
        change_percent: z.number(),
        volume_tao: z.number(),
        trades_read: z.boolean(),
        largest_trade: z
          .object({
            time: z.string(),
            side,
            tao: z.number(),
            share_of_candle_percent: z.number().optional(),
            coldkey: z.string(),
            transfer: z.boolean().optional(),
          })
          .optional(),
      }),
    ),
    large_trades: z.object({
      least_tao: z.number(),
      count: z.number(),
      bought_tao: z.number(),
      sold_tao: z.number(),
      share_percent: z.number().optional(),
      whole: z.boolean(),
      rows: z.array(
        z.object({
          time: z.string(),
          side,
          tao: z.number(),
          share_percent: z.number().optional(),
          candle_change_percent: z.number().optional(),
          coldkey: z.string(),
          other_netuid: z.number().optional(),
          transfer: z.boolean().optional(),
        }),
      ),
    }),
    wallet_count: z.number(),
    wallets: z.array(z.object({ coldkey: z.string(), bought_tao: z.number(), sold_tao: z.number(), trades: z.number() })),
    registered: z.string().optional(),
    sources: z.array(z.string()),
    note: z.string(),
  }),
  async run(args, context) {
    const { netuid, from: start, to: finish } = args as { netuid: number; from?: string; to?: string };
    const now = Math.floor(Date.now() / 1000);
    const end = Math.min(now, finish === undefined ? now : instant("to", finish, true));
    const begin = start === undefined ? end - 7 * DAY : instant("from", start);
    if (begin >= end) throw new Refused(`from must come before to, and not in the future: got ${stamp(begin)} to ${stamp(end)}.`);
    const resolution = MOVE_WIDTHS.find((one) => end - begin <= WIDTHS[one].seconds * MOST_CANDLES);
    if (!resolution) throw new Refused(`A window takes ${LONGEST_DAYS} days at most: read a longer one with get_subnet_candles.`);
    // Whole candles at both ends: the price and the trades then cover the same time, and one question makes one request to share.
    const { seconds: width, name: widthName } = WIDTHS[resolution];
    const asked = { from: Math.floor(begin / width) * width, to: Math.ceil(end / width) * width };

    const { url, candles, registered } = await readCandles(context, {
      netuid,
      resolution,
      from: String(asked.from),
      to: String(asked.to - 1),
      limit: MOST_CANDLES + 2,
    });
    const [first, newest] = [candles[0], candles.at(-1)];
    if (!first || !newest)
      throw new Refused(
        `Subnet ${netuid} has no candle from ${stamp(asked.from)} to ${stamp(asked.to)}: GET ${url} answered none of its own.${registered === undefined ? "" : ` ${cutAt(netuid, registered)}`}`,
      );
    const from = registered === undefined ? asked.from : first.time;
    const to = asked.to;

    const volumeOf = (candle: Candle) => Math.round(candle.volume * 1e9);
    const swapped = candles.reduce((sum, candle) => sum + volumeOf(candle), 0);
    const least = Math.ceil(swapped / LARGE_PART);
    const large = await largeTrades(context, netuid, from, to, least);
    const total = (wanted: Trade["side"]) => large.trades.reduce((sum, trade) => sum + (trade.side === wanted ? trade.rao : 0), 0);
    const [bought, sold] = [total("buy"), total("sell")];
    // The trades can be seconds ahead of the candles, whose volume then leaves some out: it gives no share.
    const counted = bought + sold <= swapped;
    const share = (rao: number, volume: number) => (volume > 0 && rao <= volume ? round((rao / volume) * 100) : undefined);
    const all = counted ? share(bought + sold, swapped) : undefined;
    const change = (candle: Candle) => (candle.close / candle.open - 1) * 100;
    const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
    const high = candles.reduce((a, b) => (b.high > a.high ? b : a));
    const low = candles.reduce((a, b) => (b.low < a.low ? b : a));
    const inside = (candle: Candle) => (trade: Trade) => trade.time >= candle.time && trade.time < candle.time + width;

    const movers = [...candles]
      .sort((a, b) => Math.abs(change(b)) - Math.abs(change(a)))
      .slice(0, rowsWithin(context.maxChars, SHOWN.candles))
      .filter((candle) => Math.abs(change(candle)) >= 0.1)
      .map((candle) => {
        const same = change(candle) > 0 ? "buy" : "sell";
        const trade = large.trades.find((one) => one.side === same && inside(candle)(one));
        const part = trade && share(trade.rao, volumeOf(candle));
        return {
          time: iso(candle.time),
          change_percent: round(change(candle)),
          volume_tao: candle.volume,
          trades_read: !large.cut || candle.time > large.cut.at,
          ...(trade
            ? {
                largest_trade: {
                  time: iso(trade.time),
                  side: trade.side,
                  tao: trade.rao / 1e9,
                  ...(part === undefined ? {} : { share_of_candle_percent: part }),
                  coldkey: trade.coldkey,
                  ...(trade.transfer ? { transfer: true } : {}),
                },
              }
            : {}),
        };
      });
    const rows = large.trades.slice(0, rowsWithin(context.maxChars, SHOWN.trades)).map((trade) => {
      const candle = candles.find((one) => inside(one)(trade));
      const part = counted ? share(trade.rao, swapped) : undefined;
      return {
        time: iso(trade.time),
        side: trade.side,
        tao: trade.rao / 1e9,
        ...(part === undefined ? {} : { share_percent: part }),
        ...(candle ? { candle_change_percent: round(change(candle)) } : {}),
        coldkey: trade.coldkey,
        ...(trade.other === null ? {} : { other_netuid: trade.other }),
        ...(trade.transfer ? { transfer: true } : {}),
      };
    });
    const byWallet = new Map<string, { coldkey: string; buy: number; sell: number; trades: number }>();
    for (const trade of large.trades) {
      if (trade.transfer && trade.side === "buy") continue;
      const wallet = byWallet.get(trade.coldkey) ?? { coldkey: trade.coldkey, buy: 0, sell: 0, trades: 0 };
      wallet[trade.side] += trade.rao;
      wallet.trades++;
      byWallet.set(trade.coldkey, wallet);
    }
    const wallets = [...byWallet.values()]
      .sort((a, b) => b.buy + b.sell - a.buy - a.sell)
      .slice(0, rowsWithin(context.maxChars, SHOWN.wallets))
      .map(({ coldkey, buy, sell, trades }) => ({ coldkey, bought_tao: buy / 1e9, sold_tao: sell / 1e9, trades }));

    const moved = (newest.close / first.open - 1) * 100;
    const when = (time: string) => stamp(Date.parse(time) / 1000);
    const count = large.trades.length;
    const floor = least > 0 ? `${amount(least / 1e9)} TAO or more` : "any size";
    const repeated = wallets.filter((wallet) => wallet.trades > 1);
    return {
      structured: {
        netuid,
        from: iso(from),
        to: iso(to),
        resolution,
        price: {
          open: first.open,
          close: newest.close,
          change_percent: round(moved),
          high: high.high,
          high_at: iso(high.time),
          low: low.low,
          low_at: iso(low.time),
          unit: "TAO per alpha",
        },
        volume_tao: swapped / 1e9,
        candles: movers,
        large_trades: {
          least_tao: least / 1e9,
          count,
          bought_tao: bought / 1e9,
          sold_tao: sold / 1e9,
          ...(all === undefined ? {} : { share_percent: all }),
          whole: !large.cut,
          rows,
        },
        wallet_count: byWallet.size,
        wallets,
        ...(registered === undefined ? {} : { registered: iso(registered) }),
        sources: [url, large.url],
        note: WHY,
      },
      text: [
        `Subnet ${netuid}, ${stamp(from)} to ${stamp(to)}${to > now ? ", its last candle still open" : ""}: ${first.open} to ${newest.close} TAO per alpha, ${signed(moved)}. High ${high.high} in the candle of ${stamp(high.time)}, low ${low.low} in that of ${stamp(low.time)}. ${amount(swapped / 1e9)} TAO traded. ${candles.length} ${widthName} ${candles.length === 1 ? "candle" : "candles"}: GET ${url}`,
        ...(registered === undefined ? [] : [cutAt(netuid, registered)]),
        movers.length ? "Candles that moved most:" : "No candle moved by 0.1% or more.",
        ...movers.map(({ time, change_percent, volume_tao, trades_read, largest_trade: trade }) => {
          const move = `- ${when(time)}: ${signed(change_percent)} on ${amount(volume_tao)} TAO`;
          if (trade)
            return `${move}. ${trades_read ? `Its largest ${trade.side}` : `The largest ${trade.side} read there`} is ${amount(trade.tao)} TAO, ${trade.share_of_candle_percent === undefined ? "more than its volume counts yet" : `${trade.share_of_candle_percent.toFixed(0)}% of that volume`}.`;
          return trades_read ? `${move}, with no trade of ${floor} that way.` : `${move}. Its trades were not all read, see below.`;
        }),
        count === 0
          ? `No trade of ${floor}${large.cut ? " among those read" : ""}. GET ${large.url}`
          : `${count} ${count === 1 ? "trade" : "trades"} of ${floor}: ${amount(bought / 1e9)} TAO bought, ${amount(sold / 1e9)} TAO sold, ${all === undefined ? "more than the candles' volume counts yet" : `${all.toFixed(0)}% of the volume`}. GET ${large.url}`,
        ...(large.cut
          ? [
              `Only the newest ${TRADE_PAGES * TRADES_A_PAGE} of these days' trades were read, back to ${stamp(large.cut.at)}: earlier ones are missing here, not absent. list_trades reads on with before=${large.cut.before}.`,
            ]
          : []),
        ...(count > rows.length ? [rows.length === 1 ? "The largest:" : `The ${rows.length} largest:`] : []),
        ...rows.map(
          (row) =>
            `- ${when(row.time)}: ${deed(row)}${row.share_percent === undefined ? "" : `, ${row.share_percent.toFixed(1)}% of the volume`}.${row.candle_change_percent === undefined ? "" : ` Its candle: ${signed(row.candle_change_percent)}.`}`,
        ),
        ...(repeated.length && byWallet.size > wallets.length
          ? [`Wallets with several of them, among the ${wallets.length} of ${byWallet.size} that traded most:`]
          : []),
        ...repeated.map(
          (wallet) =>
            `- Wallet ${wallet.coldkey}: ${wallet.trades} of these trades, ${amount(wallet.bought_tao)} TAO bought and ${amount(wallet.sold_tao)} TAO sold.`,
        ),
        WHY,
      ].join("\n"),
    };
  },
};
