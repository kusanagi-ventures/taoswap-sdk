/** JSON-RPC to a Bittensor node over HTTPS: one request, one answer, no socket to keep open. */

export class RpcError extends Error {
  override readonly name = "RpcError";
  /** The node's own error code, undefined when the request never got the node's answer. */
  readonly code: number | undefined;
  readonly data: unknown;
  constructor(message: string, code?: number, data?: unknown, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.data = data;
  }
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; redirect: "manual"; signal: AbortSignal },
) => Promise<Response>;

export interface RpcOptions {
  fetch?: Fetch;
  timeoutMs?: number;
  /** Milliseconds between two requests, since public nodes refuse bursts: 120 by default. */
  spacingMs?: number;
  /** Times a request refused as too many (HTTP 429) is sent again: 3 by default. */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Body<T> = { result?: T; error?: { code?: number; message?: string; data?: unknown } | string } | null;

/** A text on one line and cut short, without what would break the line or hide in it. */
export const oneLine = (text: string) => {
  const line = text.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}...` : line;
};

/** A text from outside this machine, its names included, as a quote: it reaches the model, and nobody there may write to it. */
export const quoted = (text: string) => JSON.stringify(oneLine(text));

export const said = (text: string) => `the node says ${quoted(text)}`;

export class Rpc {
  readonly url: string;
  /** The node's host, which is what messages name: an address can carry a provider's key. */
  readonly host: string;
  private readonly fetch: Fetch;
  private readonly timeoutMs: number;
  private readonly spacingMs: number;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private id = 0;
  private turn: Promise<void> = Promise.resolve();

  constructor(url: string, options: RpcOptions = {}) {
    this.url = url;
    this.host = URL.canParse(url) ? new URL(url).host : "the node";
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.spacingMs = options.spacingMs ?? 120;
    this.retries = options.retries ?? 3;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** The node's answer to `method`. A node's refusal carries its code; a request the node never answered carries none. */
  call<T>(method: string, params: unknown[] = []): Promise<T> {
    // One request at a time, spaced: the answer of each is awaited before the next leaves.
    const result = this.turn.then(() => this.send<T>(method, params));
    this.turn = result.then(
      () => this.sleep(this.spacingMs),
      () => this.sleep(this.spacingMs),
    );
    return result;
  }

  private async send<T>(method: string, params: unknown[]): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      let body: Body<T>;
      try {
        response = await this.fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
          // Followed, a redirect would take the transaction to plain http, or to a service of this machine.
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        body = (await response.json().catch(() => null)) as Body<T>;
      } catch (caught) {
        const why = caught instanceof Error ? caught.message : String(caught);
        throw new RpcError(`${method} got no answer from ${this.host}: ${oneLine(why)}`, undefined, undefined, { cause: caught });
      }
      // The node never saw a request its proxy refused as too many, so sending it again is safe, a transaction included.
      if (response.status === 429 && attempt < this.retries) {
        const wait = Number(response.headers.get("retry-after"));
        await this.sleep(Math.min(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 2000 * (attempt + 1), 10_000));
        continue;
      }
      const error = body?.error;
      // A code is the node's own verdict only on an answer the node gave: a gateway's error page can carry one too.
      if (response.ok && typeof error === "object" && error !== null && typeof error.code === "number") {
        const data = typeof error.data === "string" ? `: ${error.data}` : "";
        const words = said(`${error.message ?? "error"}${data}`);
        throw new RpcError(`${method} got error ${error.code} from ${this.host}: ${words}`, error.code, error.data);
      }
      if (response.status >= 300 && response.status < 400)
        throw new RpcError(
          `${method} got HTTP ${response.status} from ${this.host}, a redirect, which is never followed: give --rpc the address it leads to`,
        );
      if (!response.ok || error !== undefined || body?.result === undefined) {
        const why = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : "";
        throw new RpcError(`${method} got HTTP ${response.status} from ${this.host}${why ? `: ${quoted(why)}` : ""}`);
      }
      return body.result;
    }
  }
}
