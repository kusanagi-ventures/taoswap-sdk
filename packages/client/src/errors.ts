/**
 * An error the API, the proxy in front of it or the client itself raised, with the URL concerned.
 * `status` is 0 when no HTTP answer explains it: a network failure, a timeout, or a list the API cuts short.
 */
export class TaoswapError extends Error {
  override readonly name = "TaoswapError";
  readonly status: number;
  /** The API's error code, such as `VALIDATION_ERROR`; `HTTP_<status>` when the body is not JSON; or the client's own code. */
  readonly code: string;
  readonly detail: unknown;
  readonly url: string;
  /** Seconds the API asked to wait before the next request, on a 429. */
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    detail: unknown,
    url: string,
    options: { retryAfter?: number; cause?: unknown } = {},
  ) {
    super(`${code}${status ? ` (${status})` : ""} on GET ${url}: ${message}`, "cause" in options ? { cause: options.cause } : undefined);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.url = url;
    this.retryAfter = options.retryAfter;
  }

  /** The successor path a removed operation names in its 410 answer, when it has one. */
  get replacement(): string | undefined {
    const replacement = (this.detail as { replacement?: unknown } | null)?.replacement;
    return typeof replacement === "string" ? replacement : undefined;
  }
}

export function retryAfterSeconds(headers: Headers, detail: unknown): number | undefined {
  const header = headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, (date - Date.now()) / 1000);
  }
  const value = (detail as { retry_after?: unknown } | null)?.retry_after;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

export async function errorFromResponse(response: Response, url: string): Promise<TaoswapError> {
  const text = await response.text().catch(() => "");
  let body: { code?: unknown; message?: unknown; detail?: unknown } | undefined;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const code = typeof body?.code === "string" ? body.code : `HTTP_${response.status}`;
  const message = typeof body?.message === "string" ? body.message : response.statusText || "no JSON error body";
  const detail = body?.detail ?? null;
  const retryAfter = retryAfterSeconds(response.headers, detail);
  return new TaoswapError(response.status, code, message, detail, url, retryAfter === undefined ? {} : { retryAfter });
}
