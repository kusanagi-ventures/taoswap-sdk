import { type Taoswap, TaoswapError } from "taoswap";
import type { Metrics } from "./metrics.ts";
import { CLIENT_OPTIONS, defaultClient } from "./server.ts";

/** Seconds an answer is kept: the API's own cache time where INSTRUCTIONS names it, else its shortest, the candles' 15. */
const ROUTE_SECONDS: [RegExp, number][] = [
  [/^\/(v1\/)?price-history\/$/, 600],
  [/^\/(v1\/|v2\/)?subnets\/$/, 120],
];
const DEFAULT_SECONDS = 15;
/** What stands for one account in a URL: an address, a transaction by its hash or its key, an event, a lending position, a neuron. */
const ONE_ACCOUNT =
  /(?:(?<![0-9A-Za-z])|(?<=%[0-9A-Fa-f]{2}))(?:0x[0-9a-fA-F]{40,}|[1-9A-HJ-NP-Za-km-z]{46,49})(?![0-9A-Za-z])|\/(?:extrinsics|events)\/\d+-\d+|[?&](?:extrinsic_idx|position|uid)=/;

export const UPSTREAM_DEFAULTS = {
  requestsPerSecond: 4,
  maxInFlight: 4,
  maxQueued: 40,
  maxEntries: 2000,
  maxBytes: 64 * 1024 * 1024,
  maxAnswerBytes: 16 * 1024 * 1024,
} as const;

export interface UpstreamOptions {
  /** Sends a request to the API: the global fetch by default. */
  fetch?: (request: Request) => Promise<Response>;
  /** Request starts per second, 4 by default. */
  requestsPerSecond?: number;
  /** Requests in flight at once, 4 by default. */
  maxInFlight?: number;
  /** Requests that may wait for their turn; one more fails at once as BUSY. 40 by default. */
  maxQueued?: number;
  /** Answers kept, 2000 by default. */
  maxEntries?: number;
  /** Bytes of answers kept, 64 MiB by default; an answer over a quarter of it is not kept. */
  maxBytes?: number;
  /** Bytes read of one answer, 16 MiB by default: a longer one fails. */
  maxAnswerBytes?: number;
  /** Per request once it starts, the client's 20 seconds by default. */
  timeoutMs?: number;
  /** The clock of the cache times, in milliseconds; the pacing keeps the real one. */
  now?: () => number;
  /** Counts each request by how it was answered, and reports the queue and the cache at each scrape. */
  metrics?: Metrics;
}

interface Answer {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Buffer<ArrayBuffer>;
}

interface Entry {
  answer: Answer;
  expires: number;
  bytes: number;
}

interface Flight {
  answer: Promise<Answer>;
  waiters: number;
  abandon: () => void;
}

/** A request waiting for its turn, which comes once or never. */
interface Queued {
  url: string;
  start: () => void;
  fail: (error: Error) => void;
}

// The body is kept decoded, so its encoding and length no longer describe it.
const DROPPED_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding"]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
/** The longest wait a 429 imposes on a request; asked to wait longer, requests fail at once. */
const MAX_HOLD_MS = CLIENT_OPTIONS.maxRetryWaitSeconds * 1000;
/** The API's proxy blocks an address for an hour at most, whatever a header says. */
const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * What a process serving many users puts between its one Taoswap client and the API: a cache of the successful JSON answers,
 * one request for identical requests in flight, and the pacing of what reaches the API, with a bound on the requests waiting.
 * An answer about one account is neither kept nor shared: each user who asks for it has it asked anew.
 */
export class Upstream {
  readonly #send: (request: Request) => Promise<Response>;
  readonly #interval: number;
  readonly #maxInFlight: number;
  readonly #maxQueued: number;
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #maxAnswerBytes: number;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #metrics: Metrics | undefined;
  readonly #entries = new Map<string, Entry>();
  readonly #flights = new Map<string, Flight>();
  readonly #queue: Queued[] = [];
  #bytes = 0;
  #inFlight = 0;
  #nextStart = 0;
  #unshared = 0;
  #heldUntil = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: UpstreamOptions = {}) {
    this.#send = options.fetch ?? ((request) => globalThis.fetch(request));
    this.#interval = 1000 / (options.requestsPerSecond ?? UPSTREAM_DEFAULTS.requestsPerSecond);
    this.#maxInFlight = options.maxInFlight ?? UPSTREAM_DEFAULTS.maxInFlight;
    this.#maxQueued = options.maxQueued ?? UPSTREAM_DEFAULTS.maxQueued;
    this.#maxEntries = options.maxEntries ?? UPSTREAM_DEFAULTS.maxEntries;
    this.#maxBytes = options.maxBytes ?? UPSTREAM_DEFAULTS.maxBytes;
    this.#maxAnswerBytes = options.maxAnswerBytes ?? UPSTREAM_DEFAULTS.maxAnswerBytes;
    this.#timeoutMs = options.timeoutMs ?? CLIENT_OPTIONS.timeoutMs;
    this.#now = options.now ?? (() => performance.now());
    this.#metrics = options.metrics;
    this.#metrics?.gauge("taoswap_mcp_upstream_queued", "API requests waiting for their turn.", () => this.#queue.length);
    this.#metrics?.gauge("taoswap_mcp_cache_bytes", "Bytes of API answers kept in memory.", () => this.#bytes);
  }

  /** Requests waiting for their turn to reach the API. */
  get queued(): number {
    return this.#queue.length;
  }

  /** The `fetch` of the client: answers from the cache, joins an identical request in flight, or queues a new one. */
  readonly fetch = async (request: Request): Promise<Response> => {
    request.signal.throwIfAborted();
    if (ONE_ACCOUNT.test(request.url)) return toResponse(await join(this.#start(`${++this.#unshared}`, request, false), request.signal));
    const key = cacheKey(request.url);
    const entry = this.#entries.get(key);
    if (entry && entry.expires > this.#now()) {
      this.#entries.delete(key);
      this.#entries.set(key, entry);
      this.#metrics?.upstream("cached");
      return toResponse(entry.answer);
    }
    if (entry) this.#forget(key, entry);
    const joined = this.#flights.get(key);
    if (joined) this.#metrics?.upstream("joined");
    const flight = joined ?? this.#start(key, request);
    return toResponse(await join(flight, request.signal));
  };

  #start(key: string, request: Request, kept = true): Flight {
    if (this.#heldMs() > MAX_HOLD_MS) throw this.#held(0, request.url);
    // A request that starts at once waits for no turn: a queue of 0 refuses only the one that would wait.
    const startsNow = this.#queue.length === 0 && this.#inFlight < this.#maxInFlight && this.#nextTurn() <= performance.now();
    if (!startsNow && this.#queue.length >= this.#maxQueued) {
      const seconds = Math.max(1, Math.ceil(((this.#queue.length + 1) * this.#interval) / 1000));
      const message = `busy, retry in ${seconds} ${seconds === 1 ? "second" : "seconds"}: the queue of requests to the API is full, at ${this.#queue.length}`;
      this.#metrics?.upstream("busy");
      throw new TaoswapError(0, "BUSY", message, null, request.url, { retryAfter: seconds });
    }
    let leaveQueue = () => {};
    const turn = new Promise<void>((resolve, reject) => {
      const start = () => {
        this.#inFlight++;
        resolve();
      };
      const queued: Queued = { url: request.url, start, fail: reject };
      this.#queue.push(queued);
      leaveQueue = () => {
        const at = this.#queue.indexOf(queued);
        if (at < 0) return;
        this.#queue.splice(at, 1);
        this.#flights.delete(key);
        reject(new Error("every caller gave up before its turn"));
      };
    });
    const answer = turn.then(async () => {
      try {
        return await this.#call(request);
      } finally {
        this.#inFlight--;
        this.#pump();
      }
    });
    // Abandoned while queued, a request leaves the queue; once started, it runs on and fills the cache.
    const flight: Flight = { answer, waiters: 0, abandon: () => leaveQueue() };
    this.#flights.set(key, flight);
    void answer
      .then(
        (settled) => (kept ? this.#keep(key, request.url, settled) : undefined),
        () => undefined,
      )
      .finally(() => {
        if (this.#flights.get(key) === flight) this.#flights.delete(key);
      });
    this.#pump();
    return flight;
  }

  #pump(): void {
    while (this.#queue.length > 0 && this.#inFlight < this.#maxInFlight) {
      const wait = this.#nextTurn() - performance.now();
      if (wait > 0) {
        this.#timer ??= setTimeout(() => {
          this.#timer = undefined;
          this.#pump();
        }, wait);
        return;
      }
      this.#nextStart = performance.now() + this.#interval;
      this.#queue.shift()?.start();
    }
  }

  /** When the next request may start: in its turn, after the wait a 429 imposed. */
  #nextTurn(): number {
    return Math.max(this.#nextStart, this.#heldUntil);
  }

  #heldMs(): number {
    return this.#heldUntil - performance.now();
  }

  /**
   * One request to the API under its own timeout, so a waiter that gives up does not cut it short for the others.
   * A 429 stays here: the client would hold every request for it, even those that an answer kept here serves.
   */
  async #call(request: Request): Promise<Answer> {
    for (let attempt = 0; ; attempt++) {
      this.#metrics?.upstream("sent");
      const signal = AbortSignal.timeout(this.#timeoutMs);
      const response = await this.#send(new Request(request, { signal }));
      const body = await readBody(response, this.#maxAnswerBytes, request.url).catch((cause: unknown) => {
        // Cut while it arrives, an answer fails as its request would, which the client tries again.
        throw signal.aborted || cause instanceof TaoswapError ? cause : new TypeError("fetch failed", { cause });
      });
      if (response.status !== 429) {
        const headers = [...response.headers].filter(([name]) => !DROPPED_HEADERS.has(name));
        return { status: response.status, statusText: response.statusText, headers, body };
      }
      const seconds = Math.min(Math.max(1, Number(response.headers.get("retry-after")) || 1), MAX_RETRY_AFTER_SECONDS);
      this.#heldUntil = Math.max(this.#heldUntil, performance.now() + seconds * 1000);
      if (this.#heldMs() > MAX_HOLD_MS) for (const queued of this.#queue.splice(0)) queued.fail(this.#held(0, queued.url));
      if (attempt >= CLIENT_OPTIONS.maxRetries) throw this.#held(429, request.url);
      // Another request's 429 can lengthen the hold while this one waits it out, which then takes a later turn.
      for (let turn = 0; performance.now() < Math.max(turn, this.#heldUntil); ) {
        if (this.#heldMs() > MAX_HOLD_MS) throw this.#held(429, request.url);
        if (turn < this.#heldUntil) {
          turn = this.#nextTurn();
          this.#nextStart = turn + this.#interval;
        }
        await new Promise((resolve) => setTimeout(resolve, turn - performance.now()));
      }
    }
  }

  #held(status: number, url: string): TaoswapError {
    const seconds = Math.max(1, Math.ceil(this.#heldMs() / 1000));
    const message = `the API asked this server to wait ${seconds} ${seconds === 1 ? "second" : "seconds"}`;
    return new TaoswapError(status, "RATE_LIMITED", message, null, url, { retryAfter: seconds });
  }

  #keep(key: string, url: string, answer: Answer): void {
    const bytes = answer.body.length + key.length + answer.headers.reduce((sum, [n, v]) => sum + n.length + v.length, 0);
    if (this.#maxEntries === 0 || bytes > this.#maxBytes / 4 || !isJsonSuccess(answer)) return;
    const previous = this.#entries.get(key);
    if (previous) this.#forget(key, previous);
    this.#entries.set(key, { answer, expires: this.#now() + cacheSeconds(url) * 1000, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries && this.#bytes <= this.#maxBytes) break;
      this.#forget(oldest, entry);
    }
  }

  #forget(key: string, entry: Entry): void {
    this.#entries.delete(key);
    this.#bytes -= entry.bytes;
  }
}

/** An answer's body, decoded. One past `most` bytes is left where it stands: many users share the memory that reads it. */
async function readBody(response: Response, most: number, url: string): Promise<Buffer<ArrayBuffer>> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader?.read(); read?.value; read = await reader?.read()) {
    size += read.value.length;
    if (size > most) {
      void reader?.cancel();
      const message = `the answer passes ${most.toLocaleString("en-US")} bytes, more than this server reads: narrow the query`;
      throw new TaoswapError(response.status, "ANSWER_TOO_LARGE", message, null, url);
    }
    chunks.push(read.value);
  }
  return Buffer.concat(chunks);
}

/** The client of a server that many users share: one per process, its requests answered by `upstream`. */
export function upstreamClient(upstream: Upstream): Taoswap {
  // The upstream paces what reaches the API, so an answer from the cache waits for no turn.
  return defaultClient({ fetch: upstream.fetch, requestsPerSecond: Number.POSITIVE_INFINITY, maxInFlight: Number.POSITIVE_INFINITY });
}

/** Waits for the flight's answer until `signal` gives up; the last waiter to leave abandons a flight still queued. */
async function join(flight: Flight, signal: AbortSignal): Promise<Answer> {
  flight.waiters++;
  try {
    return await new Promise<Answer>((resolve, reject) => {
      const leave = () => reject(signal.reason);
      signal.addEventListener("abort", leave, { once: true });
      flight.answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
    });
  } finally {
    if (--flight.waiters === 0) flight.abandon();
  }
}

/** The URL with its query sorted, so a query given in another order finds the same answer. */
function cacheKey(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.sort();
  return parsed.href;
}

function cacheSeconds(url: string): number {
  const path = new URL(url).pathname;
  return ROUTE_SECONDS.find(([route]) => route.test(path))?.[1] ?? DEFAULT_SECONDS;
}

function isJsonSuccess(answer: Answer): boolean {
  const type = answer.headers.find(([name]) => name === "content-type")?.[1] ?? "";
  if (answer.status !== 200 || !/^application\/([\w.-]+\+)?json\s*(;|$)/i.test(type)) return false;
  try {
    JSON.parse(answer.body.toString());
    return true;
  } catch {
    return false;
  }
}

function toResponse(answer: Answer): Response {
  const body = NULL_BODY_STATUSES.has(answer.status) ? null : answer.body;
  return new Response(body, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
}
