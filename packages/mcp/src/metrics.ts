import { SEARCH_FOUND, SEARCH_KINDS, type SearchFound, type SearchKind } from "./documents.ts";

/** Distinct client names counted under their own label besides the known ones; later ones count as "other", whatever a client sends. */
export const MAX_CLIENT_NAMES = 32;

/**
 * Names Claude, Codex and ChatGPT give. Each keeps its own label, from zero, whatever names came first, and counts the names
 * that add a suffix to it, as Claude does to "Anthropic" (https://claude.com/docs/connectors/building/testing).
 */
export const KNOWN_CLIENTS = ["anthropic", "claude-ai", "claude-code", "codex-mcp-client", "openai-mcp"] as const;

/** Names an operator may add to the known ones. */
export const MAX_KNOWN_CLIENTS = 32;

/** Addresses whose last client name is kept, the oldest forgotten first. */
export const MAX_REMEMBERED_ADDRESSES = 4096;

/** A client's name as a label: lowercase letters, digits, dots, dashes and underscores, 40 characters at most, or "" when nothing is left. */
export function clientLabel(name: unknown): string {
  if (typeof name !== "string") return "";
  // Cut first: trimming the dashes of a 60,000-character name holds the process for a second.
  return name
    .slice(0, 200)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

export interface MetricsOptions {
  /** Client names counted like the known ones, such as the operator's own bot. */
  clients?: readonly string[];
}

const METHODS = new Set([
  "initialize",
  "server/discover",
  "ping",
  "tools/list",
  "tools/call",
  "prompts/list",
  "prompts/get",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "completion/complete",
  "logging/setLevel",
  "notifications/initialized",
  "notifications/cancelled",
]);

const BUCKETS = [0.05, 0.25, 1, 2.5, 5, 10, 20, 40];
const OUTCOMES = ["ok", "error", "cancelled", "failed"] as const;
const UPSTREAM_RESULTS = ["cached", "joined", "sent", "busy"] as const;

type Labels = Record<string, string>;

const escapeLabel = (value: string) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
const keyOf = (labels: Labels) =>
  Object.entries(labels)
    .map(([name, value]) => `${name}="${escapeLabel(value)}"`)
    .join(",");

class Family {
  readonly values = new Map<string, number>();
  readonly name: string;
  readonly help: string;
  readonly type: "counter" | "gauge";

  constructor(name: string, help: string, type: "counter" | "gauge") {
    this.name = name;
    this.help = help;
    this.type = type;
  }

  add(labels: Labels, by = 1): void {
    const key = keyOf(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  lines(): string[] {
    const series = [...this.values].map(([key, value]) => `${this.name}${key ? `{${key}}` : ""} ${value}`);
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`, ...series];
  }
}

/** Counters that a server shared by many users keeps for Prometheus, in its text format at GET /metrics. */
export class Metrics {
  readonly #requests = new Family(
    "taoswap_mcp_requests_total",
    "Requests at /mcp, by JSON-RPC method (unread when refused before its body was read) and HTTP status: 504 for an answer cut at the timeout, 499 for a client that left before its end.",
    "counter",
  );
  readonly #connections = new Family(
    "taoswap_mcp_connections_total",
    "Clients starting a conversation: initialize up to protocol 2025-11-25, server/discover from 2026-07-28, by the name they give.",
    "counter",
  );
  readonly #toolCalls = new Family(
    "taoswap_mcp_tool_calls_total",
    "Tool calls, by tool and outcome: ok, error (an answer flagged as an error), cancelled (cut before its end, by its client or by the timeout) or failed (the call threw).",
    "counter",
  );
  readonly #asked = new Family(
    "taoswap_mcp_client_tool_calls_total",
    "Tool calls asked for over HTTP, whatever their outcome, by tool and by client: the name the request carries, else the one its address last gave when it started a conversation, else unnamed.",
    "counter",
  );
  readonly #upstream = new Family(
    "taoswap_mcp_upstream_requests_total",
    "API requests of the tools, by result: cached, joined (an identical request in flight), sent, or busy (the queue was full).",
    "counter",
  );
  readonly #searches = new Family(
    "taoswap_mcp_searches_total",
    "Searches, by the kind of their most specific term (address, hash, number or words) and what they found: entities, only the collections the query named, or none, when every collection is offered instead.",
    "counter",
  );
  readonly #seconds = new Map<string, { buckets: number[]; sum: number; count: number }>();
  readonly #gauges: Array<{ name: string; help: string; read: () => number }> = [];
  readonly #clientNames = new Set<string>();
  readonly #knownClients = new Set<string>();
  readonly #lastClient = new Map<string, string>();
  readonly #version: string;

  // increase() and rate() miss a series' first sample, so a counter with known labels starts at zero.
  constructor(version: string, options: MetricsOptions = {}) {
    this.#version = version;
    for (const name of [...KNOWN_CLIENTS, ...(options.clients ?? [])]) {
      const client = clientLabel(name);
      if (client !== "") this.#knownClients.add(client);
    }
    for (const client of this.#startingClients()) this.#connections.add({ client }, 0);
    for (const result of UPSTREAM_RESULTS) this.#upstream.add({ result }, 0);
    for (const kind of SEARCH_KINDS) for (const found of SEARCH_FOUND) this.#searches.add({ kind, found }, 0);
  }

  /** Starts a tool's counters at zero, for the same reason. */
  tool(tool: string): void {
    // A server over HTTP registers its tools anew for each request.
    if (this.#seconds.has(tool)) return;
    for (const outcome of OUTCOMES) this.#toolCalls.add({ tool, outcome }, 0);
    for (const client of this.#startingClients()) this.#asked.add({ client, tool }, 0);
    this.#seconds.set(tool, { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 });
  }

  request(method: string | undefined, status: number): void {
    const label = method === undefined ? "unread" : METHODS.has(method) ? method : "other";
    this.#requests.add({ method: label, status: String(status) });
  }

  /** A conversation a client starts; `from`, its address, is remembered with the name for the tool calls that follow. */
  connection(clientName: unknown, from?: string): void {
    const client = this.#client(clientName);
    this.#connections.add({ client });
    if (from === undefined) return;
    this.#lastClient.delete(from);
    this.#lastClient.set(from, client);
    if (this.#lastClient.size > MAX_REMEMBERED_ADDRESSES) this.#lastClient.delete(this.#lastClient.keys().next().value ?? from);
  }

  /** A tool call asked for from the address `from`. Before protocol 2026-07-28 the request names no client: it counts for the one the address last named. */
  asked(tool: unknown, clientName: unknown, from: string): void {
    const client = clientLabel(clientName) === "" ? this.#remembered(from) : this.#client(clientName);
    this.#asked.add({ client, tool: typeof tool === "string" && this.#seconds.has(tool) ? tool : "other" });
  }

  /** The name `from` last gave, which stays remembered for as long as the address calls tools. */
  #remembered(from: string): string {
    const client = this.#lastClient.get(from);
    if (client === undefined) return "unnamed";
    this.#lastClient.delete(from);
    this.#lastClient.set(from, client);
    return client;
  }

  toolCall(tool: string, outcome: (typeof OUTCOMES)[number], seconds: number): void {
    this.#toolCalls.add({ tool, outcome });
    const histogram = this.#seconds.get(tool) ?? { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
    BUCKETS.forEach((bound, at) => {
      if (seconds <= bound) histogram.buckets[at] = (histogram.buckets[at] ?? 0) + 1;
    });
    histogram.sum += seconds;
    histogram.count++;
    this.#seconds.set(tool, histogram);
  }

  upstream(result: (typeof UPSTREAM_RESULTS)[number]): void {
    this.#upstream.add({ result });
  }

  search(kind: SearchKind, found: SearchFound): void {
    this.#searches.add({ kind, found });
  }

  /** A value read at each scrape, such as the requests waiting for their turn. */
  gauge(name: string, help: string, read: () => number): void {
    this.#gauges.push({ name, help, read });
  }

  render(): string {
    const lines = [
      "# HELP taoswap_mcp_info The server's version.",
      "# TYPE taoswap_mcp_info gauge",
      `taoswap_mcp_info{version="${escapeLabel(this.#version)}"} 1`,
      ...this.#requests.lines(),
      ...this.#connections.lines(),
      ...this.#toolCalls.lines(),
      ...this.#asked.lines(),
      "# HELP taoswap_mcp_tool_seconds Seconds a tool call took, by tool.",
      "# TYPE taoswap_mcp_tool_seconds histogram",
    ];
    for (const [tool, histogram] of this.#seconds) {
      const name = escapeLabel(tool);
      BUCKETS.forEach((bound, at) => {
        lines.push(`taoswap_mcp_tool_seconds_bucket{tool="${name}",le="${bound}"} ${histogram.buckets[at]}`);
      });
      lines.push(`taoswap_mcp_tool_seconds_bucket{tool="${name}",le="+Inf"} ${histogram.count}`);
      lines.push(`taoswap_mcp_tool_seconds_sum{tool="${name}"} ${histogram.sum}`);
      lines.push(`taoswap_mcp_tool_seconds_count{tool="${name}"} ${histogram.count}`);
    }
    lines.push(...this.#upstream.lines(), ...this.#searches.lines());
    for (const gauge of this.#gauges)
      lines.push(`# HELP ${gauge.name} ${gauge.help}`, `# TYPE ${gauge.name} gauge`, `${gauge.name} ${gauge.read()}`);
    return `${lines.join("\n")}\n`;
  }

  /** The label a client counts under: a known name's, its own among the first other names seen, "other" for the rest. */
  #client(name: unknown): string {
    const label = clientLabel(name);
    if (label === "") return "unnamed";
    const known = this.#knownClient(label);
    if (known !== undefined) return known;
    if (this.#clientNames.has(label)) return label;
    if (this.#clientNames.size >= MAX_CLIENT_NAMES) return "other";
    this.#clientNames.add(label);
    return label;
  }

  /** The known name `label` is, or the longest one it adds a suffix to after a dash, a dot or an underscore. */
  #knownClient(label: string): string | undefined {
    if (this.#knownClients.has(label)) return label;
    let found: string | undefined;
    for (const known of this.#knownClients) {
      const next = label.startsWith(known) ? label[known.length] : undefined;
      if (next !== undefined && "-._".includes(next) && known.length > (found?.length ?? 0)) found = known;
    }
    return found;
  }

  #startingClients(): string[] {
    return [...this.#knownClients, "other", "unnamed"];
  }
}
