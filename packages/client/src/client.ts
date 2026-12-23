import { errorFromResponse, TaoswapError } from "./errors.ts";
import { Pacer, PausedTooLong, sleep } from "./pacer.ts";
import type { paths } from "./schema.ts";

export const VERSION = "0.5.6";
export const DEFAULT_BASE_URL = "https://api.taoswap.org";
const REPOSITORY = "https://github.com/kusanagi-ventures/taoswap-sdk";
/** The API serves no page starting past this offset: a page-number walk ends there. */
const MAX_OFFSET = 10_000;
/** Operations paged with `limit` and `offset`, two lists at once, instead of `page`. */
const OFFSET_PAGED = new Set<string>(["/account-transactions/"]);
const DEFAULT_MAX_PAGES = 1000;

type Operation<P extends keyof paths> = paths[P] extends { get: infer O } ? O : never;
/** Every path the API serves with GET. */
export type GetPath = { [P in keyof paths]: paths[P] extends { get: { responses: unknown } } ? P : never }[keyof paths];
type Params<P extends GetPath> = Operation<P> extends { parameters: infer T } ? T : never;
type PathParams<P extends GetPath> = Params<P> extends { path: infer T } ? T : never;
type QueryParams<P extends GetPath> = Params<P> extends { query?: infer T } ? NonNullable<T> : never;
type RequiredKey<T> = { [K in keyof T]-?: T extends Record<K, unknown> ? K : never }[keyof T];
type Needs<P extends GetPath, K extends string> = K extends RequiredKey<Params<P>> ? true : false;
export type GetInit<P extends GetPath> = ([PathParams<P>] extends [never] ? { path?: undefined } : { path: PathParams<P> }) &
  ([QueryParams<P>] extends [never]
    ? { query?: undefined }
    : Needs<P, "query"> extends true
      ? { query: QueryParams<P> }
      : { query?: QueryParams<P> }) & { signal?: AbortSignal };
type InitArgs<P extends GetPath> =
  Needs<P, "path"> extends true ? [init: GetInit<P>] : Needs<P, "query"> extends true ? [init: GetInit<P>] : [init?: GetInit<P>];
export type GetResponse<P extends GetPath> =
  Operation<P> extends { responses: { 200: { content: { "application/json": infer R } } } } ? R : unknown;
/** One row of an answer's list: `results` unless `K` names another, such as `transfers`. */
export type ListItem<P extends GetPath, K extends string = "results"> =
  GetResponse<P> extends { [Key in K]?: readonly (infer T)[] | null } ? T : never;
export type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

export interface DeprecationNotice {
  url: string;
  /** The `Deprecation` header: `@<unix seconds>` of the announcement. */
  deprecation: string;
  /** The `Sunset` header: the HTTP date from which the operation answers 410. */
  sunset: string | null;
  link: string | null;
}

export interface TaoswapOptions {
  baseUrl?: string;
  /** Names your application in the User-Agent (Node only), so Taoswap can reach you before a breaking change. */
  userAgent?: string;
  fetch?: (request: Request) => Promise<Response>;
  /** Request starts per second, 4 by default. */
  requestsPerSecond?: number;
  /** Requests in flight at once, 4 by default. */
  maxInFlight?: number;
  /** Retries after a 429, a 502, 503 or 504, or a network failure; 2 by default. */
  maxRetries?: number;
  /** The longest pause a 429 imposes, however many follow each other; a 429 whose own Retry-After is longer fails at once. 60 by default. */
  maxRetryWaitSeconds?: number;
  /** Per attempt, 30,000 by default. */
  timeoutMs?: number;
  /** Called once per path answering with a `Deprecation` header; warns on the console by default. */
  onDeprecation?: (notice: DeprecationNotice) => void;
}

export interface PaginateOptions<K extends string = string> {
  /** The list to walk when an answer holds another than `results`, such as `transfers` on `/account-transactions/`. */
  listKey?: K;
  maxItems?: number;
  /** Stops quietly when given; the default of 1000 throws `PAGE_LIMIT` instead, so a walk is never cut in silence. */
  maxPages?: number;
  /** Accepts a walk the API's depth cap ends before the list does, instead of throwing `LIST_TRUNCATED`. */
  allowTruncated?: boolean;
}

interface Answer {
  response: Response;
  text: string;
}

interface Pagination {
  page?: number;
  page_size?: number;
  has_next?: boolean;
  total_count?: number | null;
  reachable_count?: number;
  truncated?: boolean;
  next_before?: string | null;
  next_cursor?: string | null;
}

const isNode = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node !== undefined;
const isTimeout = (error: unknown) => (error as { name?: unknown } | null)?.name === "TimeoutError";
// The TypeError messages fetch rejects with when the network fails, in Node, Chromium, Firefox, Safari and React Native.
const NETWORK_FAILURE =
  /^(fetch failed|failed to fetch|networkerror when attempting to fetch resource\.?|load failed|network request failed)$/i;
const isNetworkFailure = (error: unknown) => error instanceof TypeError && NETWORK_FAILURE.test(error.message);
// Browsers hide a manual redirect behind an opaque answer with status 0; Node returns the 3xx itself.
const isRedirect = (response: Response) => response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

export class Taoswap {
  readonly baseUrl: string;
  readonly #pacer: Pacer;
  readonly #fetch: (request: Request) => Promise<Response>;
  readonly #userAgent: string | undefined;
  readonly #maxRetries: number;
  readonly #maxRetryWaitMs: number;
  readonly #timeoutMs: number;
  readonly #onDeprecation: (notice: DeprecationNotice) => void;
  readonly #deprecatedPaths = new Set<string>();

  constructor(options: TaoswapOptions = {}) {
    this.baseUrl = withoutTrailingSlashes(options.baseUrl ?? DEFAULT_BASE_URL);
    this.#pacer = new Pacer(options.requestsPerSecond ?? 4, options.maxInFlight ?? 4);
    this.#fetch = options.fetch ?? ((request) => globalThis.fetch(request));
    const ownAgent = `taoswap/${VERSION} (npm; +${REPOSITORY})`;
    this.#userAgent = isNode ? [options.userAgent, ownAgent].filter(Boolean).join(" ") : undefined;
    this.#maxRetries = options.maxRetries ?? 2;
    this.#maxRetryWaitMs = (options.maxRetryWaitSeconds ?? 60) * 1000;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#onDeprecation = options.onDeprecation ?? warnDeprecation;
  }

  /** Typed GET of any operation: the path template, its `path` parameters and its `query`. */
  async get<P extends GetPath>(path: P, ...init: InitArgs<P>): Promise<GetResponse<P>> {
    const {
      path: pathParams,
      query,
      signal,
    } = (init[0] ?? {}) as { path?: Record<string, unknown>; query?: Record<string, QueryValue>; signal?: AbortSignal };
    return (await this.#getJson(this.#build(path, pathParams ?? {}, query ?? {}), signal)) as GetResponse<P>;
  }

  /** Untyped GET of a concrete path such as `/v2/subnets/64/`, returning the body and the exact URL called. */
  async request(
    path: string,
    query: Record<string, QueryValue> = {},
    { signal }: { signal?: AbortSignal | undefined } = {},
  ): Promise<{ data: unknown; url: string }> {
    const url = this.url(path, query);
    return { data: await this.#getJson(url, signal), url };
  }

  /** The URL a request for a concrete path would call; a missing trailing slash is added, as every API route ends with one. */
  url(path: string, query: Record<string, QueryValue> = {}): string {
    return this.#build(path, {}, query);
  }

  /**
   * Yields each row of the answer's list, walking its cursor where it has one (`after`, or `before` on `/trades/`), else `page`, or
   * `offset` on `/account-transactions/`.
   * Throws `LIST_TRUNCATED` when the API's depth cap ends the walk before the list does, once every reachable row is yielded.
   */
  async *paginate<P extends GetPath, K extends string = "results">(
    path: P,
    init?: GetInit<P>,
    options: PaginateOptions<K> = {},
  ): AsyncGenerator<ListItem<P, K>> {
    const offsetPaged = OFFSET_PAGED.has(path);
    if (offsetPaged && !options.listKey) throw new TypeError(`${path} answers two lists: pass listKey "transfers" or "stake_transfers"`);
    const listKey = options.listKey ?? "results";
    const maxItems = options.maxItems ?? Number.POSITIVE_INFINITY;
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    const base = (init ?? {}) as { path?: Record<string, unknown>; query?: Record<string, QueryValue>; signal?: AbortSignal };
    const query: Record<string, QueryValue> = { ...base.query };
    const seen = new Set<string>();
    let rowsBefore: number | undefined;
    let fullPage = 0;
    let count = 0;
    for (let pages = 0; ; pages++) {
      const url = this.#build(path, base.path ?? {}, query);
      if (pages >= maxPages) {
        if (options.maxPages !== undefined) return;
        throw new TaoswapError(
          0,
          "PAGE_LIMIT",
          `${maxPages} pages read and more remain: pass maxPages to read further`,
          { pages, rows: count },
          url,
        );
      }
      if (seen.has(url))
        throw new TaoswapError(0, "PAGINATION_STALLED", "the API pointed back to a page already read", { rows: count }, url);
      seen.add(url);
      const body = (await this.#getJson(url, base.signal)) as Record<string, unknown> | null;
      const items = body?.[listKey];
      if (!Array.isArray(items)) throw new TypeError(`GET ${url} answers no \`${listKey}\` list: pass listKey`);
      for (const item of items) {
        if (count >= maxItems) return;
        count++;
        yield item as ListItem<P, K>;
      }
      if (count >= maxItems) return;
      if (offsetPaged) {
        // The server may serve fewer rows than `limit` asks: step by the rows received, and end on an empty page or a short one.
        if (items.length === 0 || items.length < fullPage) return;
        fullPage = items.length;
        const offset = Number(query.offset ?? 0) + items.length;
        if (offset > MAX_OFFSET) {
          if (options.allowTruncated) return;
          throw truncated(url, count, null);
        }
        query.offset = offset;
        continue;
      }
      // A list inside a larger answer has an envelope of its own, such as `delegators_pagination`.
      const pagination = (body?.[`${listKey}_pagination`] ?? body?.pagination ?? {}) as Pagination;
      if (pagination.next_cursor) {
        query.after = pagination.next_cursor;
        delete query.page;
        continue;
      }
      // A cursor reads at any depth, so the page without a next one is the last.
      if (pagination.next_cursor === null) return;
      rowsBefore ??= "before" in query ? 0 : ((pagination.page ?? 1) - 1) * (pagination.page_size ?? items.length);
      if (pagination.next_before && (pagination.has_next || pagination.truncated)) {
        query.before = pagination.next_before;
        delete query.page;
        continue;
      }
      if (pagination.has_next && items.length > 0) {
        query.page = (pagination.page ?? Number(query.page ?? 1)) + 1;
        continue;
      }
      if (!options.allowTruncated && walkWasCut(pagination, rowsBefore + count, items.length)) {
        throw truncated(url, count, typeof pagination.total_count === "number" ? pagination.total_count : null);
      }
      return;
    }
  }

  #build(template: string, pathParams: Record<string, unknown>, query: Record<string, QueryValue>): string {
    if (!template.startsWith("/") || template.startsWith("//") || /[?#]/.test(template)) {
      throw new TypeError(`Expected a path starting with one "/" and no query, got ${template}`);
    }
    const filled = template.replace(/\{([^{}]+)\}/g, (_, name: string) => {
      const value = pathParams[name];
      if (value === undefined || value === null || value === "") throw new TypeError(`${template} needs the ${name} path parameter`);
      // A URL resolves "." and ".." as path segments, which would leave the operation.
      if (value === "." || value === "..") throw new TypeError(`${template} takes no "${value}" as ${name}`);
      return encodeURIComponent(String(value));
    });
    const url = new URL(this.baseUrl + (filled.endsWith("/") ? filled : `${filled}/`));
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(name, Array.isArray(value) ? value.join(",") : String(value));
    }
    return url.toString();
  }

  async #getJson(url: string, signal?: AbortSignal): Promise<unknown> {
    const answer = await this.#send(new Request(url, { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) }));
    try {
      return JSON.parse(answer.text);
    } catch (error) {
      throw new TaoswapError(answer.response.status, "INVALID_JSON", "the answer is not JSON", null, url, { cause: error });
    }
  }

  async #send(request: Request): Promise<Answer> {
    for (let attempt = 0; ; attempt++) {
      request.signal.throwIfAborted();
      const heldMs = this.#pacer.pausedFor;
      // A Retry-After longer than this client waits: refuse here rather than spend the address's refusals.
      if (heldMs > this.#maxRetryWaitMs) throw held(heldMs, request.url);
      let answer: Answer;
      try {
        answer = await this.#pacer.run(() => this.#receive(request), this.#maxRetryWaitMs, request.signal);
      } catch (error) {
        // The caller's reason comes first, as it may be a timeout too.
        request.signal.throwIfAborted();
        if (error instanceof PausedTooLong) throw held(error.pausedMs, request.url);
        if (isTimeout(error))
          throw new TaoswapError(0, "TIMEOUT", `no answer within ${this.#timeoutMs} ms`, null, request.url, { cause: error });
        if (!isNetworkFailure(error)) throw error;
        if (attempt >= this.#maxRetries) throw new TaoswapError(0, "NETWORK_ERROR", errorText(error), null, request.url, { cause: error });
        await sleep(1000 * 2 ** attempt, request.signal);
        continue;
      }
      const { response } = answer;
      if (isRedirect(response)) {
        await response.body?.cancel().catch(() => undefined);
        throw redirected(response, request.url);
      }
      if (response.ok) {
        this.#pacer.succeeded();
        this.#checkDeprecation(response, request.url);
        return answer;
      }
      const error = await errorFromResponse(response, request.url);
      if (error.status === 429) {
        // Every 429 holds the whole client, even when this request gives up, so a caller that logs and goes on stays paced.
        const serverMs = Math.max(1, error.retryAfter ?? 1) * 1000;
        this.#pacer.rateLimited(serverMs, this.#maxRetryWaitMs);
        request.signal.throwIfAborted();
        if (serverMs > this.#maxRetryWaitMs || attempt >= this.#maxRetries) throw error;
        continue;
      }
      request.signal.throwIfAborted();
      const waitMs = this.#retryDelay(error, attempt);
      if (waitMs === undefined) throw error;
      await sleep(waitMs, request.signal);
    }
  }

  /** One request and the text it answers, read in the same turn: an answer still arriving counts as in flight. */
  async #receive(request: Request): Promise<Answer> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const response = await this.#fetch(this.#prepare(request, timeout));
    if (!response.ok) return { response, text: "" };
    try {
      return { response, text: await response.text() };
    } catch (error) {
      // Runtimes end the body of an aborted request each with an error of their own.
      request.signal.throwIfAborted();
      timeout.throwIfAborted();
      if (isTimeout(error) || (error as { name?: unknown } | null)?.name === "AbortError") throw error;
      // Each runtime words a connection cut here its own way: it is retried as the failure of a request.
      throw new TypeError("fetch failed", { cause: error });
    }
  }

  #prepare(request: Request, timeout: AbortSignal): Request {
    const headers = new Headers(request.headers);
    if (this.#userAgent) headers.set("User-Agent", this.#userAgent);
    return new Request(request, {
      headers,
      // Following a redirect would let an answer from another host pass for the API's.
      redirect: "manual",
      signal: AbortSignal.any([request.signal, timeout]),
    });
  }

  #retryDelay(error: TaoswapError, attempt: number): number | undefined {
    if (attempt >= this.#maxRetries) return undefined;
    // QUERY_TIMEOUT is the API's own 503: the same query would time out again.
    if ([502, 503, 504].includes(error.status) && error.code !== "QUERY_TIMEOUT") return 1000 * 2 ** attempt;
    return undefined;
  }

  #checkDeprecation(response: Response, url: string): void {
    const deprecation = response.headers.get("deprecation");
    const path = new URL(url).pathname;
    if (!deprecation || this.#deprecatedPaths.has(path)) return;
    this.#deprecatedPaths.add(path);
    this.#onDeprecation({ url, deprecation, sunset: response.headers.get("sunset"), link: response.headers.get("link") });
  }
}

/** Whether a page walk that ran out of pages left rows behind the API's depth cap. */
function walkWasCut(pagination: Pagination, rows: number, lastPageRows: number): boolean {
  if ("truncated" in pagination) return pagination.truncated === true;
  const total = typeof pagination.total_count === "number" ? pagination.total_count : undefined;
  const reachable =
    typeof pagination.reachable_count === "number" && pagination.reachable_count > 0 ? pagination.reachable_count : undefined;
  const expected = total ?? reachable;
  if (expected !== undefined) return expected > rows;
  const { page, page_size: size } = pagination;
  // Without totals, a full last page at the depth cap may hide more rows.
  return page !== undefined && size !== undefined && size > 0 && lastPageRows >= size && page * size > MAX_OFFSET;
}

function truncated(url: string, rows: number, total: number | null): TaoswapError {
  const count = (n: number) => n.toLocaleString("en-US");
  const of = total === null ? "" : ` of ${count(total)}`;
  return new TaoswapError(
    0,
    "LIST_TRUNCATED",
    `the API pages this list no deeper than offset ${count(MAX_OFFSET)}, so the walk stopped after ${count(rows)}${of} rows: narrow it (a date range, one netuid, fewer kinds) or pass allowTruncated`,
    { rows, total_count: total },
    url,
  );
}

function redirected(response: Response, url: string): TaoswapError {
  const message = "the API answered with a redirect, which this client does not follow";
  return new TaoswapError(response.status, "REDIRECTED", message, { location: response.headers.get("location") }, url);
}

/** A request refused because a 429 holds the client longer than it waits. */
function held(pausedMs: number, url: string): TaoswapError {
  const seconds = Math.ceil(pausedMs / 1000);
  const message = `the API asked this client to wait ${seconds} more seconds, so the request was not sent`;
  return new TaoswapError(0, "RATE_LIMITED", message, null, url, { retryAfter: seconds });
}

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

function errorText(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error instanceof Error ? error.message : String(error)}${cause}`;
}

function warnDeprecation(notice: DeprecationNotice): void {
  const sunset = notice.sunset ? `, and answers 410 from ${notice.sunset}` : "";
  // The query names whose account was asked for, which a log has no use for: a callback gets it whole.
  console.warn(`taoswap: ${notice.url.split("?")[0]} is deprecated${sunset}. See https://api.taoswap.org/changelog/`);
}
