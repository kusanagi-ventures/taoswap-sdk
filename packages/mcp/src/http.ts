import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import {
  createMcpHandler,
  localhostAllowedOrigins,
  type McpServer,
  validateHostHeader,
  validateOriginHeader,
} from "@modelcontextprotocol/server";
import type { Metrics } from "./metrics.ts";

export const HTTP_DEFAULTS = {
  port: 8080,
  host: "127.0.0.1",
  ratePerIp: 120,
  concurrentPerIp: 8,
  concurrent: 64,
  timeoutSeconds: 60,
} as const;

/** An MCP request is one small JSON-RPC message: no tool's arguments come near this. */
export const MAX_BODY_BYTES = 64 * 1024;
const HEADERS_TIMEOUT_MS = 10_000;
const RECEIVE_TIMEOUT_MS = 15_000;
/** From a request's headers to the end of its body, which every client sends in one go. */
const BODY_TIMEOUT_MS = 5_000;

export interface HttpOptions {
  /** Builds the MCP server that answers one request. */
  factory: () => McpServer;
  /** Reverse proxies in front of the server, each appending to X-Forwarded-For; 0, the default, ignores the header. */
  trustProxy?: number;
  /** Host header names accepted, ports aside; any host when absent. */
  allowedHosts?: string[];
  /** Origin header names accepted, localhost by default; a request without an Origin, as non-browser clients send, passes. */
  allowedOrigins?: string[];
  /** Requests a minute per client address, which may come in one burst. */
  ratePerIp?: number;
  /** Requests at once per client address. */
  concurrentPerIp?: number;
  /** Requests at once in all. */
  concurrent?: number;
  /** From a request's arrival to the end of its answer. */
  timeoutMs?: number;
  /** From a request's headers to the end of its body, 5 seconds by default. */
  bodyTimeoutMs?: number;
  onerror?: (error: Error) => void;
  /** The clock of the per-address token buckets, in milliseconds. */
  now?: () => number;
  /** Counts requests, the clients that start a conversation and the tools each asks for, served at GET /metrics; without it, /metrics is not found. */
  metrics?: Metrics;
}

interface Refusal {
  status: number;
  retryAfter?: number;
  message: string;
}

/** A request its client's limits let in. */
interface Admitted {
  /** Counts the messages of its body, once read: each is a request of its own, and the server's slots hold no request still arriving. */
  begin: (messages: number) => Refusal | undefined;
  end: () => void;
}

/** A Node HTTP server, not yet listening, that serves MCP statelessly at /mcp and its health at /healthz. */
export function createHttpServer(options: HttpOptions): Server {
  const onerror = options.onerror ?? (() => undefined);
  const trustProxy = options.trustProxy ?? 0;
  const allowedOrigins = options.allowedOrigins ?? localhostAllowedOrigins();
  const timeoutMs = options.timeoutMs ?? HTTP_DEFAULTS.timeoutSeconds * 1000;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
  const limits = new Limits(
    options.ratePerIp ?? HTTP_DEFAULTS.ratePerIp,
    options.concurrentPerIp ?? HTTP_DEFAULTS.concurrentPerIp,
    options.concurrent ?? HTTP_DEFAULTS.concurrent,
    options.now ?? (() => performance.now()),
  );
  const mcp = createMcpHandler(options.factory, { maxRequestBodySize: MAX_BODY_BYTES, onerror });

  const serveMcp = async (req: IncomingMessage, res: ServerResponse, from: string, admitted: Admitted) => {
    let method: string | undefined;
    let timedOut = false;
    // "close" follows every answer, whole or cut: one cut at the timeout counts as 504, one whose client left as 499.
    res.once("close", () => options.metrics?.request(method, timedOut ? 504 : res.writableFinished ? res.statusCode : 499));
    if (options.allowedHosts) {
      const host = validateHostHeader(req.headers.host, options.allowedHosts);
      if (!host.ok) return reply(res, 403, host.message);
    }
    const origin = validateOriginHeader(req.headers.origin, allowedOrigins);
    if (!origin.ok) return reply(res, 403, origin.message);

    const ended = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) ended.abort();
    });
    let id: string | number | null = null;
    const deadline = setTimeout(() => {
      timedOut = true;
      const message = `Gateway Timeout: no answer within ${timeoutMs / 1000} seconds`;
      if (!res.headersSent) reply(res, 504, message, {}, id);
      // A stream already open ends on the error, so its client learns why no answer comes.
      else if (String(res.getHeader("content-type")).startsWith("text/event-stream"))
        res.end(`event: message\ndata: ${errorBody(504, message, id)}\n\n`);
      else res.destroy();
      ended.abort();
    }, timeoutMs);
    try {
      const body = await readBody(req, MAX_BODY_BYTES, bodyTimeoutMs);
      if (body === "gone" || ended.signal.aborted) return;
      if (body === "too large") return reply(res, 413, `Payload Too Large: the body must not exceed ${MAX_BODY_BYTES} bytes`);
      if (body === "too slow") return reply(res, 408, `Request Timeout: the body must arrive within ${bodyTimeoutMs / 1000} seconds`);
      const content = parse(body);
      const message = messageOf(content);
      const refused = admitted.begin(Array.isArray(content) ? Math.max(1, content.length) : 1);
      if (refused) return refuse(res, refused);
      id = requestId(message);
      method = typeof message?.method === "string" ? message.method : "invalid";
      if (method === "initialize") options.metrics?.connection(message?.params?.clientInfo?.name, from);
      if (method === "server/discover") options.metrics?.connection(message?.params?._meta?.[CLIENT_INFO]?.name, from);
      const request = new Request(new URL(req.url ?? "/mcp", "http://localhost"), {
        method: "POST",
        headers: headersOf(req),
        signal: ended.signal,
      });
      // Counted once the factory has run, which is what tells the metrics the server's tools, and whatever became of the call.
      const response = await mcp.fetch(request, { parsedBody: content }).finally(() => {
        if (method === "tools/call") options.metrics?.asked(message?.params?.name, message?.params?._meta?.[CLIENT_INFO]?.name, from);
      });
      if (res.headersSent || res.destroyed) return void (await response.body?.cancel());
      await send(res, response);
    } catch (caught) {
      // What the timeout's own abort breaks is no error of the server's.
      if (!timedOut) throw caught;
    } finally {
      clearTimeout(deadline);
    }
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?", 1)[0];
    if (path === "/metrics" && options.metrics) {
      if (!reads(req, res)) return;
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" });
      return void res.end(req.method === "HEAD" ? undefined : options.metrics.render());
    }
    // People open the URL wherever it is shared; MCP clients never ask for HTML.
    if ((path === "/" || path === "/mcp") && (req.method === "GET" || req.method === "HEAD") && wantsPage(req)) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https://taoswap.org",
        "X-Content-Type-Options": "nosniff",
      });
      return void res.end(req.method === "HEAD" ? undefined : landingPage(serverUrl(req, options.allowedHosts)));
    }
    if (path === "/healthz") {
      if (!reads(req, res)) return;
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return void res.end('{"status":"ok"}');
    }
    if (path !== "/mcp") return reply(res, 404, "Not Found: MCP is served at /mcp");
    // Serving without sessions, the server has no stream to open on GET and no session to end on DELETE.
    if (req.method !== "POST") return reply(res, 405, "Method not allowed.", { Allow: "POST" });
    const from = clientKey(clientAddress(req, trustProxy));
    const admitted = limits.admit(from);
    if ("status" in admitted) {
      options.metrics?.request(undefined, admitted.status);
      return refuse(res, admitted);
    }
    try {
      await serveMcp(req, res, from, admitted);
    } finally {
      admitted.end();
    }
  };

  const server = createServer(
    { headersTimeout: HEADERS_TIMEOUT_MS, requestTimeout: RECEIVE_TIMEOUT_MS, connectionsCheckingInterval: 2_000 },
    (req, res) => {
      // A client that leaves mid-request is no fault of the server's: nothing to report.
      req.on("error", () => undefined);
      res.on("error", () => undefined);
      route(req, res).catch((caught: unknown) => {
        onerror(caught instanceof Error ? caught : new Error(String(caught)));
        if (res.headersSent) res.destroy();
        else reply(res, 500, "Internal server error");
      });
    },
  );
  server.on("close", () => void mcp.close().catch(onerror));
  return server;
}

/** The client's address: the socket's, or behind `trustProxy` proxies, the X-Forwarded-For entry the outermost one appended. */
function clientAddress(req: IncomingMessage, trustProxy: number): string {
  const socket = req.socket.remoteAddress ?? "";
  if (trustProxy === 0) return socket;
  const header = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);
  // Earlier entries come from the client, which can write anything there.
  const hop = hops[Math.max(0, hops.length - trustProxy)];
  const address = hop === undefined ? "" : withoutPort(hop);
  return isIP(address) ? address : socket;
}

/** The key of a client's limits: its IPv4 address, or the /64 network of an IPv6 one, which one host often holds whole. */
export function clientKey(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  if (isIP(address) !== 6) return address;
  const [head = "", tail] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

function withoutPort(hop: string): string {
  if (hop.startsWith("[")) return hop.slice(1, hop.indexOf("]"));
  const parts = hop.split(":");
  return parts.length === 2 ? (parts[0] ?? "") : hop;
}

/** A token bucket and a count of requests in progress per client, and a count of all requests in progress. */
class Limits {
  readonly #buckets = new Map<string, { tokens: number; at: number; active: number }>();
  readonly #perMinute: number;
  readonly #perClient: number;
  readonly #total: number;
  readonly #now: () => number;
  #active = 0;
  #sweepAt = 1024;

  constructor(perMinute: number, perClient: number, total: number, now: () => number) {
    this.#perMinute = perMinute;
    this.#perClient = perClient;
    this.#total = total;
    this.#now = now;
  }

  /** Admits a request from `key`, or says why it is refused. */
  admit(key: string): Admitted | Refusal {
    if (this.#active >= this.#total) return this.#full();
    const now = this.#now();
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      this.#sweep(now);
      bucket = { tokens: this.#perMinute, at: now, active: 0 };
      this.#buckets.set(key, bucket);
    }
    bucket.tokens = this.#refilled(bucket, now);
    bucket.at = now;
    const refused = this.#take(bucket, 1);
    if (refused) return refused;
    const client = bucket;
    let ofClient = 1;
    let ofServer = 0;
    return {
      begin: (messages) => {
        const most = Math.min(this.#perClient, this.#perMinute);
        if (messages > most)
          return { status: 400, message: `Bad Request: a batch of ${messages} messages, over the ${most} an address may send at once` };
        const more = this.#active + messages > this.#total ? this.#full() : this.#take(client, messages - 1, messages);
        if (more) return more;
        ofClient = messages;
        ofServer = messages;
        this.#active += messages;
        return undefined;
      },
      end: () => {
        client.active -= ofClient;
        this.#active -= ofServer;
      },
    };
  }

  /** Counts `requests` more from a client, unless it has too many in progress or asks too often: it then waits for the `again` that a new try costs. */
  #take(client: { tokens: number; active: number }, requests: number, again = requests): Refusal | undefined {
    if (client.active + requests > this.#perClient)
      return {
        status: 429,
        retryAfter: 1,
        message: `Too Many Requests: ${client.active} requests from this address in progress, of the ${this.#perClient} it may have`,
      };
    if (client.tokens < requests) {
      const seconds = Math.ceil(((again - client.tokens) * 60) / this.#perMinute);
      return {
        status: 429,
        retryAfter: seconds,
        message: `Too Many Requests: over ${this.#perMinute} a minute from this address, retry in ${seconds} seconds`,
      };
    }
    client.tokens -= requests;
    client.active += requests;
    return undefined;
  }

  #full(): Refusal {
    return {
      status: 503,
      retryAfter: 1,
      message: `Service Unavailable: ${this.#total} requests in progress, the most this server takes`,
    };
  }

  #refilled(bucket: { tokens: number; at: number }, now: number): number {
    return Math.min(this.#perMinute, bucket.tokens + ((now - bucket.at) / 60_000) * this.#perMinute);
  }

  /** Forgets the idle clients whose bucket is full again, so the map stays as large as the recent clients. */
  #sweep(now: number): void {
    if (this.#buckets.size < this.#sweepAt) return;
    for (const [key, bucket] of this.#buckets)
      if (bucket.active === 0 && this.#refilled(bucket, now) >= this.#perMinute) this.#buckets.delete(key);
    this.#sweepAt = Math.max(1024, this.#buckets.size * 2);
  }
}

type Unread = "too large" | "too slow" | "gone";

function readBody(req: IncomingMessage, limit: number, timeoutMs: number): Promise<Buffer | Unread> {
  return new Promise((resolve) => {
    if (Number(req.headers["content-length"]) > limit) return resolve("too large");
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (body: Buffer | Unread) => {
      clearTimeout(timer);
      req.off("data", onData).off("end", onEnd).off("close", onClose);
      resolve(body);
    };
    const timer = setTimeout(() => {
      req.pause();
      stop("too slow");
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) return void chunks.push(chunk);
      req.pause();
      stop("too large");
    };
    const onEnd = () => stop(Buffer.concat(chunks));
    const onClose = () => stop("gone");
    req.on("data", onData).on("end", onEnd).on("close", onClose);
  });
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
  }
  return headers;
}

/** Writes a web Response to a Node one, its body streamed until it ends or the client leaves. */
async function send(res: ServerResponse, response: Response): Promise<void> {
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  res.writeHead(response.status);
  if (!response.body) return void res.end();
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  res.once("close", cancel);
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      // The timeout ended the answer on an event of its own.
      if (res.writableEnded) return cancel();
      if (!res.write(chunk.value)) await drained(res);
    }
    if (!res.writableEnded) res.end();
  } finally {
    res.off("close", cancel);
  }
}

function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done).off("close", done);
      resolve();
    };
    res.on("drain", done).on("close", done);
  });
}

function reply(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
  id: string | number | null = null,
): void {
  // The body may be left unread, so the connection is not reused.
  res.writeHead(status, { "Content-Type": "application/json", Connection: "close", ...headers });
  res.end(errorBody(status, message, id));
}

function refuse(res: ServerResponse, { status, message, retryAfter }: Refusal): void {
  reply(res, status, message, retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) });
}

function errorBody(status: number, message: string, id: string | number | null): string {
  return JSON.stringify({ jsonrpc: "2.0", error: { code: status === 500 ? -32603 : -32000, message }, id });
}

/** Whether the request only reads, answering 405 to one that does not. */
function reads(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  reply(res, 405, "Method not allowed.", { Allow: "GET, HEAD" });
  return false;
}

const CLIENT_INFO = "io.modelcontextprotocol/clientInfo";

function wantsPage(req: IncomingMessage): boolean {
  const accept = String(req.headers.accept ?? "");
  return accept.includes("text/html") && !accept.includes("text/event-stream");
}

/** The URL clients add, from a Host the server accepts and that holds nothing but a name and a port. */
function serverUrl(req: IncomingMessage, allowedHosts: string[] | undefined): string {
  const host = (req.headers.host ?? "").toLowerCase();
  if (!/^[a-z0-9.-]{1,253}(:\d{1,5})?$/.test(host)) return "https://<this host>/mcp";
  if (allowedHosts && !validateHostHeader(host, allowedHosts).ok) return "https://<this host>/mcp";
  const local = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d+)?$/.test(host);
  return `${local ? "http" : "https"}://${host}/mcp`;
}

const html = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function landingPage(url: string): string {
  const at = html(url);
  const about = "Live Bittensor data for AI assistants: subnets, prices, validators and portfolios, free and without an API key.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Taoswap MCP server</title>
<meta name="description" content="${about}">
<meta property="og:title" content="Taoswap MCP server">
<meta property="og:description" content="${about}">
<meta property="og:image" content="https://taoswap.org/icons/icon-512x512.png">
<style>
body { font: 16px/1.55 system-ui, sans-serif; max-width: 44rem; margin: 3rem auto; padding: 0 1.25rem; color: #151716; }
pre, code { font: 14px/1.5 ui-monospace, "SF Mono", Menlo, monospace; background: #f2f2ef; }
pre { padding: 0.75rem 1rem; overflow-x: auto; }
code { padding: 0.1rem 0.3rem; }
</style>
</head>
<body>
<h1>Taoswap MCP server</h1>
<p>This address serves AI assistants, not browsers: it is an MCP server with live Bittensor data (subnets, prices, validators and portfolios), free and without an API key. Trades come back as taoswap.org links that you review and sign in your own wallet.</p>
<h2>Add it to your assistant</h2>
<p>Claude Code:</p>
<pre>claude mcp add --transport http taoswap ${at}</pre>
<p>Codex:</p>
<pre>codex mcp add taoswap --url ${at}</pre>
<p>claude.ai, Claude mobile, ChatGPT and other clients: add a custom connector with the URL <code>${at}</code>.</p>
<p>Every client's setup, the tools and the prompts: <a href="https://docs.taoswap.org/developers/mcp/">docs.taoswap.org</a>. To run your own server: <a href="https://github.com/kusanagi-ventures/taoswap-sdk/tree/main/packages/mcp">taoswap-mcp on GitHub</a>.</p>
</body>
</html>
`;
}

interface Message {
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; clientInfo?: { name?: unknown }; _meta?: { [CLIENT_INFO]?: { name?: unknown } } };
}

/** What a body holds, undefined when it is not JSON. It is read once: counted from one reading and served from another, a batch could pass for one message. */
function parse(body: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
}

/** The message a body holds alone, null for a batch or anything else. */
function messageOf(content: unknown): Message | null {
  return typeof content === "object" && !Array.isArray(content) ? (content as Message | null) : null;
}

function requestId(message: Message | null): string | number | null {
  const id = message?.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}
