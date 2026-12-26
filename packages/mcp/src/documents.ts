import type { QueryValue } from "taoswap";
import { z } from "zod";
import { ellipsis, isObject, type JsonObject } from "./json.ts";
import type { ShapeOptions } from "./shape.ts";
import { addressProblem } from "./ss58.ts";
import { BALANCE_SPARE, SUBNET_FIELDS, VALIDATOR_FIELDS, VALIDATOR_SPARE } from "./tools.ts";

/** The pages that search results and fetched documents point to, which ChatGPT cites. */
export const SITE = "https://taoswap.org";

/** Hits kept from the API's search, those one call reads of each kind, and the calls one search makes at most. */
export const MAX_RESULTS = 10;
export const LOOKUP_HITS = 5;
export const MAX_LOOKUPS = 4;

export interface SearchResult {
  id: string;
  title: string;
  url: string;
}

/** What `fetch` reads for one document id, and how the answer gives its title and page. */
export interface DocumentSource {
  path: string;
  query: Record<string, QueryValue>;
  shape?: ShapeOptions;
  /** The part of the answer that is the document, undefined when the answer holds none. */
  pick?(data: unknown): unknown;
  title(item: unknown): string;
  url(item: unknown): string;
}

export const searchInput = z.strictObject({
  query: z.string().describe("Words, a subnet netuid or name, a validator name, an SS58 address, a block number or an extrinsic hash."),
});
export const searchOutput = z.object({
  results: z.array(z.object({ id: z.string(), title: z.string(), url: z.string() })),
});
export const fetchInput = z.strictObject({
  id: z
    .string()
    .describe(
      "An id from search: subnet:64, validator:5F..., account:5F..., block:5000000, extrinsic:0x..., subnets, validators, tao-price or network.",
    ),
});
export const fetchOutput = z.object({
  id: z.string(),
  title: z.string(),
  text: z.string(),
  url: z.string(),
  metadata: z.record(z.string(), z.string()).optional(),
});

type Row = JsonObject;
const str = (row: Row, key: string) => (typeof row[key] === "string" ? (row[key] as string) : undefined);
const num = (row: Row, key: string) => (Number.isInteger(row[key]) ? (row[key] as number) : undefined);

/** Text written on chain, made fit for a title: one line, without control characters, and too short to hold a whole address. */
export function label(text: string | undefined): string | undefined {
  const flat = text
    ?.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return undefined;
  return ellipsis(flat, 40);
}

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const isAddress = (text: string) => addressProblem(text) === undefined;
const HASH = /^0x[0-9a-f]{64}$/;

export const SEARCH_KINDS = ["address", "hash", "number", "words"] as const;
export const SEARCH_FOUND = ["entities", "collections", "none"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];
export type SearchFound = (typeof SEARCH_FOUND)[number];

interface Collection extends SearchResult {
  match: RegExp;
  source: Omit<DocumentSource, "title" | "url">;
}

const COLLECTIONS: Collection[] = [
  {
    id: "subnets",
    title: "Bittensor subnets: alpha prices, market caps, emissions and volume",
    url: `${SITE}/subnets`,
    match: /\b(subnets?|netuids?|alpha|dtao|market ?caps?|emissions?|sn\d+)\b/i,
    source: {
      path: "/v2/subnets/",
      query: {},
      shape: { listKey: "results", defaultFields: SUBNET_FIELDS, sortBy: "market_cap", sortDir: "desc" },
    },
  },
  {
    id: "validators",
    title: "Bittensor validators: take, yields, stake and delegators",
    url: `${SITE}/validators`,
    match: /\b(validators?|delegat\w*|nominat\w*|stak\w*|ap[ry]s?|yields?|take)\b/i,
    source: { path: "/v2/validators/", query: {}, shape: { listKey: "results", defaultFields: VALIDATOR_FIELDS, maxItems: 50 } },
  },
  {
    id: "tao-price",
    title: "TAO price in US dollars, daily, the last 30 days",
    url: `${SITE}/price`,
    match: /\b(tao|bittensor)\b.*\b(price|usd|dollars?|worth|value)\b|\b(price|usd|dollars?|worth|value)\b.*\b(tao|bittensor)\b/i,
    source: { path: "/price-history/", query: { limit: 30 }, shape: { listKey: "results", keepLast: true } },
  },
  {
    id: "network",
    title: "Bittensor network stats: stake on root, TAO in pools, free TAO and accounts",
    url: `${SITE}/metrics`,
    match: /\b(network|supply|circulating|registration|accounts?|holders?|root)\b/i,
    source: { path: "/network-stats/", query: {} },
  },
];

const STOPWORDS = new Set(
  (
    "about account address against all alpha also and any apr apy are best between bittensor block blocks can cap chain chart coin " +
    "coins compare comparison crypto current daily data day days delegate delegation does dtao emission emissions explain extrinsic " +
    "for from give has hash have history how info into its just know last latest like list many market miner miners mining month most " +
    "much need netuid network next now only over overview past per please price prices show stake staking subnet subnets tao tell " +
    "than that the their there this today token tokens top trend under validator validators value versus volume wallet want week what " +
    "when where which who why with worth year yield yields"
  ).split(" "),
);

/** The terms worth a search of their own, most specific first: addresses, hashes, numbers, then words. */
export function searchTerms(query: string): string[] {
  const terms = new Set<string>();
  let rest = query;
  // Each match leaves the text, so the letters of an address or a hash never come back as words.
  const consume = (pattern: RegExp, term: (match: string, group: string | undefined) => string) => {
    rest = rest.replace(pattern, (match: string, group: unknown) => {
      terms.add(term(match, typeof group === "string" ? group : undefined));
      return " ";
    });
  };
  consume(/\b5[1-9A-HJ-NP-Za-km-z]{47}\b/g, (address) => address);
  consume(/\b0x[0-9a-fA-F]{64}\b/g, (hash) => hash.toLowerCase());
  consume(/\b(?:sn|subnet|netuid)\s*#?\s*(\d{1,5})\b/gi, (match, netuid) => netuid ?? match);
  consume(/(?<![\w.,])\d{1,10}(?![\w.,])/g, (number) => number);
  for (const [word] of rest.matchAll(/\p{L}[\p{L}\p{N}_-]{2,}/gu)) if (!STOPWORDS.has(word.toLowerCase())) terms.add(word);
  return [...terms];
}

/** The kind of a query's most specific term: what the metrics count, since they never hold the query. */
export function searchKind(query: string): SearchKind {
  const [first = ""] = searchTerms(query.trim().slice(0, 200));
  if (isAddress(first)) return "address";
  if (HASH.test(first)) return "hash";
  return /^\d+$/.test(first) ? "number" : "words";
}

/** A fragment of an address, not a word that happens to occur inside some addresses. */
const looksLikeAddress = (term: string) => /^[1-9A-HJ-NP-Za-km-z]{8,48}$/.test(term) && /\d/.test(term);

const RANK = ["subnet", "validator", "account", "extrinsic", "block"];

/** One hit of GET /search/ as a search result, or undefined for a hit not worth a document. */
export function resultOf(hit: unknown, term: string): SearchResult | undefined {
  if (!isObject(hit)) return undefined;
  switch (hit.type) {
    case "subnet": {
      const netuid = num(hit, "subnet_id");
      if (netuid === undefined) return undefined;
      const name = label(str(hit, "name"));
      return { id: `subnet:${netuid}`, title: `Subnet ${netuid}${name ? `: ${name}` : ""}`, url: `${SITE}/subnets/${netuid}` };
    }
    case "validator": {
      const hotkey = str(hit, "validator_hotkey");
      if (!hotkey || !isAddress(hotkey)) return undefined;
      return {
        id: `validator:${hotkey}`,
        title: `Validator ${label(str(hit, "name")) ?? short(hotkey)}`,
        url: `${SITE}/validators/${hotkey}`,
      };
    }
    case "account": {
      const address = str(hit, "ss58_address");
      if (!address || !isAddress(address) || hit.is_coldkey !== true || !looksLikeAddress(term)) return undefined;
      return { id: `account:${address}`, title: `Account ${address}`, url: `${SITE}/portfolio/${address}` };
    }
    case "extrinsic": {
      const [block, index, hash] = [num(hit, "block_number"), num(hit, "extrinsic_index"), str(hit, "hash")?.toLowerCase()];
      if (block === undefined || index === undefined || !hash || !HASH.test(hash)) return undefined;
      const call = [str(hit, "module"), str(hit, "call")].filter(Boolean).join(".");
      return {
        id: `extrinsic:${hash}`,
        title: `Extrinsic ${block}-${index}${call ? `: ${call}` : ""}`,
        url: `${SITE}/extrinsics/${block}-${index}`,
      };
    }
    case "block": {
      const block = num(hit, "block_number");
      if (block === undefined) return undefined;
      return { id: `block:${block}`, title: `Block ${block}`, url: `${SITE}/blocks/${block}` };
    }
    default:
      return undefined;
  }
}

/**
 * Search results for a query, in the shape ChatGPT's deep research reads: the API's search on the whole query, then on its
 * terms when the whole finds nothing, then the collections its words name, or all of them when nothing else matched;
 * `found` says which of the three it came to.
 */
export async function searchDocuments(
  query: string,
  lookup: (term: string) => Promise<unknown[]>,
): Promise<{ results: SearchResult[]; found: SearchFound }> {
  const text = query.trim().slice(0, 200);
  if (text === "") return { results: [], found: "none" };
  const byId = new Map<string, SearchResult>();
  const take = (hits: unknown[], term: string) => {
    for (const hit of hits) {
      const result = resultOf(hit, term);
      if (result && !byId.has(result.id)) byId.set(result.id, result);
    }
  };
  take(await lookup(text), text);
  if (byId.size === 0) {
    for (const term of searchTerms(text).slice(0, MAX_LOOKUPS - 1)) if (term !== text) take(await lookup(term), term);
  }
  const rank = (result: SearchResult) => RANK.indexOf(result.id.slice(0, result.id.indexOf(":")));
  const entities = [...byId.values()].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_RESULTS);
  const named = COLLECTIONS.filter((collection) => collection.match.test(text));
  const collections = entities.length === 0 && named.length === 0 ? COLLECTIONS : named;
  return {
    results: [...entities, ...collections.map(({ id, title, url }) => ({ id, title, url }))],
    found: entities.length > 0 ? "entities" : named.length > 0 ? "collections" : "none",
  };
}

/** The hits of a /search/ answer. */
export function hitsOf(data: unknown): unknown[] {
  return isObject(data) && Array.isArray(data.results) ? data.results : [];
}

/** What `fetch` reads for an id that `search` returns, or undefined for any other id. */
export function documentSource(id: string): DocumentSource | undefined {
  const collection = COLLECTIONS.find((c) => c.id === id);
  if (collection) return { ...collection.source, title: () => collection.title, url: () => collection.url };
  const colon = id.indexOf(":");
  if (colon < 0) return undefined;
  const [kind, key] = [id.slice(0, colon), id.slice(colon + 1)];
  switch (kind) {
    case "subnet": {
      if (!/^\d{1,5}$/.test(key) || Number(key) > 65535) return undefined;
      const netuid = Number(key);
      return {
        path: `/v2/subnets/${netuid}/`,
        query: { omit: "neurons,conviction,hyperparameters" },
        title: (item) => {
          const name = isObject(item) ? label(str(item, "name")) : undefined;
          return `Subnet ${netuid}${name ? `: ${name}` : ""}`;
        },
        url: () => `${SITE}/subnets/${netuid}`,
      };
    }
    case "validator": {
      if (!isAddress(key)) return undefined;
      return {
        path: `/v2/validators/${key}/`,
        query: { omit: "history,delegators" },
        // A document travels JSON-encoded, which leaves its rows less room than a tool's answer.
        shape: { spare: { ...VALIDATOR_SPARE, monitoring: "subnet_id,ownership,stake,apy_7d" } },
        title: (item) => {
          const identity = isObject(item) && isObject(item.identity) ? item.identity : {};
          return `Validator ${label(str(identity, "name")) ?? short(key)}`;
        },
        url: () => `${SITE}/validators/${key}`,
      };
    }
    case "account": {
      if (!isAddress(key)) return undefined;
      return {
        path: "/portfolio-balance/",
        query: { account: key, days: 7, subnets: "all" },
        shape: { listKey: "results", spare: BALANCE_SPARE, keepLast: true },
        title: () => `Account ${key}`,
        url: () => `${SITE}/portfolio/${key}`,
      };
    }
    case "block": {
      if (!/^\d{1,10}$/.test(key)) return undefined;
      const block = Number(key);
      return {
        path: "/search/",
        query: { q: key, type: "block", limit: 1 },
        pick: (data) => hitsOf(data).find((hit) => isObject(hit) && hit.type === "block" && hit.block_number === block),
        title: () => `Block ${block}`,
        url: () => `${SITE}/blocks/${block}`,
      };
    }
    case "extrinsic": {
      const hash = key.toLowerCase();
      if (!HASH.test(hash)) return undefined;
      return {
        path: "/search/",
        query: { q: hash, type: "extrinsic", limit: 1 },
        pick: (data) => hitsOf(data).find((hit) => isObject(hit) && hit.type === "extrinsic" && str(hit, "hash")?.toLowerCase() === hash),
        title: (item) => resultOf(item, hash)?.title ?? `Extrinsic ${hash}`,
        url: (item) => resultOf(item, hash)?.url ?? SITE,
      };
    }
    default:
      return undefined;
  }
}

/** The operations of openapi/manifest.json that each tool reads. */
export const DOCUMENT_OPERATIONS = {
  search: ["/search/"],
  fetch: [
    ...new Set([
      ...COLLECTIONS.map((c) => c.source.path),
      "/v2/subnets/{netuid}/",
      "/v2/validators/{hotkey}/",
      "/portfolio-balance/",
      "/search/",
    ]),
  ].sort(),
} as const;
