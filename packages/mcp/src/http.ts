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
  onerror?: (error: Error) => void;
  /** The clock of the per-address token buckets, in milliseconds. */
  now?: () => number;
  /** Counts requests and the clients that start a conversation, served at GET /metrics; without it, /metrics is not found. */
  metrics?: Metrics;
}

interface Refusal {
  status: number;
  retryAfter: number;
  message: string;
}

/** A Node HTTP server, not yet listening, that serves MCP statelessly at /mcp and its health at /healthz. */
export function createHttpServer(options: HttpOptions): Server {
  const onerror = options.onerror ?? (() => undefined);
  const trustProxy = options.trustProxy ?? 0;
  const allowedOrigins = options.allowedOrigins ?? localhostAllowedOrigins();
  const timeoutMs = options.timeoutMs ?? HTTP_DEFAULTS.timeoutSeconds * 1000;
  const limits = new Limits(
    options.ratePerIp ?? HTTP_DEFAULTS.ratePerIp,
    options.concurrentPerIp ?? HTTP_DEFAULTS.concurrentPerIp,
    options.concurrent ?? HTTP_DEFAULTS.concurrent,
    options.now ?? (() => performance.now()),
  );
  const mcp = createMcpHandler(options.factory, { maxRequestBodySize: MAX_BODY_BYTES, onerror });

  const serveMcp = async (req: IncomingMessage, res: ServerResponse) => {
    let method: string | undefined;
    res.once("finish", () => options.metrics?.request(method, res.statusCode));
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
      ended.abort();
      if (res.headersSent) res.destroy();
      else reply(res, 504, `Gateway Timeout: no answer within ${timeoutMs / 1000} seconds`, {}, id);
    }, timeoutMs);
    try {
      const body = await readBody(req, MAX_BODY_BYTES);
      if (body === "gone" || ended.signal.aborted) return;
      if (body === "too large") return reply(res, 413, `Payload Too Large: the body must not exceed ${MAX_BODY_BYTES} bytes`);
      const message = parse(body);
      id = requestId(message);
      method = typeof message?.method === "string" ? message.method : "invalid";
      if (method === "initialize") options.metrics?.connection(message?.params?.clientInfo?.name);
      if (method === "server/discover") options.metrics?.connection(message?.params?._meta?.[CLIENT_INFO]?.name);
      const request = new Request(new URL(req.url ?? "/mcp", "http://localhost"), {
        method: "POST",
        headers: headersOf(req),
        body: new Uint8Array(body),
        signal: ended.signal,
      });
      const response = await mcp.fetch(request);
      if (res.headersSent || res.destroyed) return void (await response.body?.cancel());
      await send(res, response);
    } finally {
      clearTimeout(deadline);
    }
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?", 1)[0];
    if (path === "/metrics" && options.metrics) {
      if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "Method not allowed.", { Allow: "GET, HEAD" });
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" });
      return void res.end(req.method === "HEAD" ? undefined : options.metrics.render());
    }
    if (path === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "Method not allowed.", { Allow: "GET, HEAD" });
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return void res.end('{"status":"ok"}');
    }
    if (path !== "/mcp") return reply(res, 404, "Not Found: MCP is served at /mcp");
    // Serving without sessions, the server has no stream to open on GET and no session to end on DELETE.
    if (req.method !== "POST") return reply(res, 405, "Method not allowed.", { Allow: "POST" });
    const admitted = limits.admit(clientKey(clientAddress(req, trustProxy)));
    if (typeof admitted !== "function") {
      options.metrics?.request(undefined, admitted.status);
      return reply(res, admitted.status, admitted.message, { "Retry-After": String(admitted.retryAfter) });
    }
    try {
      await serveMcp(req, res);
    } finally {
      admitted();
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

  /** Admits a request from `key` and returns the call that ends it, or the reason it is refused. */
  admit(key: string): (() => void) | Refusal {
    if (this.#active >= this.#total)
      return {
        status: 503,
        retryAfter: 1,
        message: `Service Unavailable: ${this.#total} requests in progress, the most this server takes`,
      };
    const now = this.#now();
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      this.#sweep(now);
      bucket = { tokens: this.#perMinute, at: now, active: 0 };
      this.#buckets.set(key, bucket);
    }
    bucket.tokens = this.#refilled(bucket, now);
    bucket.at = now;
    if (bucket.active >= this.#perClient)
      return {
        status: 429,
        retryAfter: 1,
        message: `Too Many Requests: ${bucket.active} requests from this address in progress, the most it may have`,
      };
    if (bucket.tokens < 1) {
      const seconds = Math.ceil(((1 - bucket.tokens) * 60) / this.#perMinute);
      return {
        status: 429,
        retryAfter: seconds,
        message: `Too Many Requests: over ${this.#perMinute} a minute from this address, retry in ${seconds} seconds`,
      };
    }
    bucket.tokens -= 1;
    bucket.active++;
    this.#active++;
    const admitted = bucket;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      admitted.active--;
      this.#active--;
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

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too large" | "gone"> {
  return new Promise((resolve) => {
    if (Number(req.headers["content-length"]) > limit) return resolve("too large");
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (body: Buffer | "too large" | "gone") => {
      req.off("data", onData).off("end", onEnd).off("close", onClose);
      resolve(body);
    };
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
      if (!res.write(chunk.value)) await drained(res);
    }
    res.end();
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
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: status === 500 ? -32603 : -32000, message }, id }));
}

const CLIENT_INFO = "io.modelcontextprotocol/clientInfo";

interface Message {
  id?: unknown;
  method?: unknown;
  params?: { clientInfo?: { name?: unknown }; _meta?: { [CLIENT_INFO]?: { name?: unknown } } };
}

function parse(body: Buffer): Message | null {
  try {
    const message: unknown = JSON.parse(body.toString("utf8"));
    return typeof message === "object" && message !== null && !Array.isArray(message) ? (message as Message) : null;
  } catch {
    return null;
  }
}

function requestId(message: Message | null): string | number | null {
  const id = message?.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}
