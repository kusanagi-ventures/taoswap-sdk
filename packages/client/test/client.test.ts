import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { type DeprecationNotice, Taoswap, TaoswapError, VERSION } from "../src/index.ts";
import { clock } from "../src/pacer.ts";

type Handler = (request: Request, call: number) => Response | Promise<Response>;

function mock(handler: Handler, options: ConstructorParameters<typeof Taoswap>[0] = {}) {
  const calls: Request[] = [];
  const at: number[] = [];
  const client = new Taoswap({
    requestsPerSecond: 1000,
    ...options,
    fetch: async (request) => {
      calls.push(request);
      at.push(clock.now());
      return handler(request, calls.length);
    },
  });
  return { client, calls, at };
}

/** Runs `test` on a clock that only moves when the client sleeps, so hours of backoff take no time. */
async function withFakeClock(test: () => Promise<void>): Promise<void> {
  const real = { ...clock };
  let now = 1_000_000;
  clock.now = () => now;
  clock.sleep = async (ms) => {
    now += Math.max(0, ms);
  };
  try {
    await test();
  } finally {
    Object.assign(clock, real);
  }
}

const gaps = (times: number[]) => times.slice(1).map((time, i) => time - (times[i] ?? 0));

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const envelope = (code: string, message: string, detail: unknown = null) => ({ error: true, code, message, detail });

/** Runs `stop` once the request is aborted. Until then a timer stands for its socket: AbortSignal.timeout's own lets Node 22 exit. */
function onAbort(request: Request, stop: () => void): void {
  if (request.signal.aborted) {
    stop();
    return;
  }
  const socket = setTimeout(() => {}, 60_000);
  request.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(socket);
      stop();
    },
    { once: true },
  );
}

const unanswered = (request: Request) =>
  new Promise<Response>((_, reject) => {
    onAbort(request, () => reject(request.signal.reason));
  });

/** An answer whose body stops arriving, and ends with `error` once the request aborts. */
const stalled = (request: Request, error: () => unknown, status = 200) =>
  new Response(new ReadableStream({ start: (controller) => onAbort(request, () => controller.error(error())) }), { status });

const ofTheRuntime = () => new DOMException("BodyStreamBuffer was aborted", "AbortError");

describe("Taoswap client", () => {
  it("builds the URL from the path template and the query, and names itself in the User-Agent", async () => {
    const { client, calls } = mock(() => json({ id: 64 }), { userAgent: "my-bot/1.0" });
    const subnet = await client.get("/v2/subnets/{netuid}/", { path: { netuid: 64 }, query: { omit: "neurons", delegators: true } });
    assert.equal(subnet.id, 64);
    assert.equal(calls[0]?.url, "https://api.taoswap.org/v2/subnets/64/?omit=neurons&delegators=true");
    assert.equal(calls[0]?.method, "GET");
    assert.equal(
      calls[0]?.headers.get("user-agent"),
      `my-bot/1.0 taoswap/${VERSION} (npm; +https://github.com/kusanagi-ventures/taoswap-sdk)`,
    );
  });

  it("keeps VERSION in step with package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(VERSION, pkg.version);
  });

  it("rejects with the API's code, message, detail and URL", async () => {
    const { client } = mock(() => json(envelope("VALIDATION_ERROR", "netuid is required", { netuid: ["required"] }), 400));
    const error = await client.get("/subnet-price-history/", { query: { netuid: Number.NaN } }).catch((e) => e);
    assert.ok(error instanceof TaoswapError);
    assert.equal(error.status, 400);
    assert.equal(error.code, "VALIDATION_ERROR");
    assert.equal(
      error.message,
      "VALIDATION_ERROR (400) on GET https://api.taoswap.org/subnet-price-history/?netuid=NaN: netuid is required",
    );
    assert.deepEqual(error.detail, { netuid: ["required"] });
    assert.equal(error.url, "https://api.taoswap.org/subnet-price-history/?netuid=NaN");
  });

  it("names the replacement of a removed operation", async () => {
    const body = envelope("ENDPOINT_REMOVED", "/old/ was removed on 2026-08-29.", { removed_on: "2026-08-29", replacement: "/v2/new/" });
    const { client } = mock(() => json(body, 410));
    const error = await client.request("/old/").catch((e) => e);
    assert.equal(error.code, "ENDPOINT_REMOVED");
    assert.equal(error.replacement, "/v2/new/");
  });

  it("reports the proxy's HTML errors with their status", async () => {
    const { client, calls } = mock(() => new Response("<html>Bad Gateway</html>", { status: 502, statusText: "Bad Gateway" }), {
      maxRetries: 0,
    });
    const error = await client.request("/network-stats/").catch((e) => e);
    assert.equal(error.code, "HTTP_502");
    assert.equal(error.status, 502);
    assert.match(error.message, /Bad Gateway/);
    assert.equal(calls.length, 1);
  });

  it("refuses a redirect instead of following it to another host", async () => {
    const { client, calls } = mock(
      () => new Response(null, { status: 301, headers: { location: "https://elsewhere.example/v2/subnets/" } }),
    );
    const error = await client.request("/v2/subnets/").catch((e) => e);
    assert.ok(error instanceof TaoswapError);
    assert.equal(error.code, "REDIRECTED");
    assert.equal(error.status, 301);
    assert.deepEqual(error.detail, { location: "https://elsewhere.example/v2/subnets/" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.redirect, "manual");
  });

  it("waits out a 429's Retry-After once, then succeeds", async () => {
    await withFakeClock(async () => {
      const { client, at } = mock((_, call) =>
        call === 1
          ? json(envelope("RATE_LIMITED", "Too many requests", { retry_after: 3 }), 429, { "retry-after": "3" })
          : json({ ok: true }),
      );
      const { data } = await client.request("/network-stats/");
      assert.deepEqual(data, { ok: true });
      assert.deepEqual(gaps(at), [3000]);
    });
  });

  it("never waits less than a second after a 429, whatever Retry-After says", async () => {
    await withFakeClock(async () => {
      const { client, at } = mock((_, call) =>
        call === 1 ? json(envelope("RATE_LIMITED", "slow down"), 429, { "retry-after": "0" }) : json({}),
      );
      await client.request("/network-stats/");
      assert.deepEqual(gaps(at), [1000]);
    });
  });

  it("stops after maxRetries, pausing the client before it throws", async () => {
    await withFakeClock(async () => {
      const { client, at } = mock((_, call) => (call <= 2 ? json(envelope("RATE_LIMITED", "slow down"), 429) : json({})), {
        maxRetries: 1,
      });
      const error = await client.request("/trades/").catch((e) => e);
      assert.equal(error.status, 429);
      assert.equal(at.length, 2);
      await client.request("/trades/");
      assert.deepEqual(gaps(at), [1000, 2000], "the last 429 still paused the next request");
    });
  });

  it("doubles the shared pause on consecutive 429s, and a success resets it", async () => {
    await withFakeClock(async () => {
      const limited = () => json(envelope("RATE_LIMITED", "slow down"), 429, { "retry-after": "1" });
      const { client, at } = mock((_, call) => (call === 1 || call === 2 || call === 4 ? limited() : json({})), { maxRetries: 3 });
      await client.request("/network-stats/");
      await client.request("/network-stats/");
      const [first, second, , fourth] = gaps(at);
      assert.deepEqual([first, second, fourth], [1000, 2000, 1000], "1 second, then 2, then 1 again after a success");
    });
  });

  it("keeps sustained refusals to one attempt per capped wait, for a caller that logs and goes on", async () => {
    await withFakeClock(async () => {
      const { client, at } = mock(() => json(envelope("RATE_LIMITED", "slow down"), 429), { requestsPerSecond: 4 });
      for (let call = 0; call < 40; call++) {
        const error = await client.request("/trades/").catch((e) => e);
        assert.equal(error.status, 429, "every attempt reached the API: none was refused for want of a pause");
      }
      const between = gaps(at);
      assert.deepEqual(
        between.slice(0, 7).map((gap) => gap / 1000),
        [1, 2, 4, 8, 16, 32, 60],
      );
      assert.ok(
        between.slice(6).every((gap) => gap >= 60_000),
        "at most one attempt per maxRetryWaitSeconds once the doubling reaches it",
      );
    });
  });

  it("fails at once on a Retry-After above maxRetryWaitSeconds, and sends nothing until it has passed", async () => {
    await withFakeClock(async () => {
      const banned = () => json(envelope("RATE_LIMITED", "banned", { retry_after: 3600 }), 429, { "retry-after": "3600" });
      const { client, at } = mock((_, call) => (call === 1 ? banned() : json({})));
      const first = await client.request("/trades/").catch((e) => e);
      assert.equal(first.status, 429);
      assert.equal(first.retryAfter, 3600);
      assert.equal(at.length, 1);
      const held = await client.request("/trades/").catch((e) => e);
      assert.equal(held.status, 0);
      assert.equal(held.code, "RATE_LIMITED");
      assert.equal(held.retryAfter, 3600);
      assert.equal(at.length, 1, "the held request was not sent");
      await clock.sleep(3_540_000);
      await client.request("/trades/");
      assert.deepEqual(gaps(at), [3_600_000], "it went out once the API's wait had passed");
    });
  });

  it("fails a request already waiting for its turn when a 429 asks for longer than maxRetryWaitSeconds", async () => {
    const banned = () => json(envelope("RATE_LIMITED", "banned", { retry_after: 2 }), 429, { "retry-after": "2" });
    const { client, calls } = mock((_, call) => (call === 1 ? banned() : json({})), { requestsPerSecond: 4, maxRetryWaitSeconds: 0.1 });
    const started = Date.now();
    const [first, second] = await Promise.all([1, 2].map(() => client.request("/trades/").catch((e) => e)));
    assert.equal(first.status, 429);
    assert.equal(second.code, "RATE_LIMITED");
    assert.equal(second.status, 0, "refused here, not by the API");
    assert.equal(calls.length, 1, "the waiting request was not sent");
    assert.ok(Date.now() - started < 1000, "it did not sleep through the API's 2 seconds");
  });

  it("retries a network failure, then rejects with a TaoswapError carrying its cause", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED") });
    const { client, calls } = mock(() => Promise.reject(refused), { maxRetries: 1 });
    const error = await client.request("/network-stats/").catch((e) => e);
    assert.ok(error instanceof TaoswapError);
    assert.equal(error.code, "NETWORK_ERROR");
    assert.equal(error.status, 0);
    assert.equal(error.cause, refused);
    assert.equal(error.message, "NETWORK_ERROR on GET https://api.taoswap.org/network-stats/: fetch failed: connect ECONNREFUSED");
    assert.equal(calls.length, 2);
  });

  it("rethrows any other TypeError at once", async () => {
    const { client, calls } = mock(() => Promise.reject(new TypeError("Cannot read properties of undefined")));
    const error = await client.request("/network-stats/").catch((e) => e);
    assert.ok(error instanceof TypeError);
    assert.equal(calls.length, 1);
  });

  it("turns a timeout into a TaoswapError, without retrying it", async () => {
    for (const handler of [unanswered, (request: Request) => stalled(request, ofTheRuntime)]) {
      const { client, calls } = mock(handler, { timeoutMs: 50 });
      const error = await client.request("/network-stats/").catch((e) => e);
      assert.ok(error instanceof TaoswapError);
      assert.equal(error.code, "TIMEOUT");
      assert.equal((error.cause as Error).name, "TimeoutError");
      assert.equal(calls.length, 1);
    }
  });

  it("never takes a timeout of the caller's own for the client's", async () => {
    const { client } = mock(unanswered);
    const signal = AbortSignal.timeout(20);
    assert.equal(await client.get("/network-stats/", { signal }).catch((e) => e), signal.reason);
  });

  it("ends the wait of an aborted request at once, and lets the next one start in its place", async () => {
    const aborted = async (client: Taoswap, count = 1) => {
      const leaving = new AbortController();
      const left = Array.from({ length: count }, () => client.get("/network-stats/", { signal: leaving.signal }).catch((e) => e));
      await new Promise((resolve) => setTimeout(resolve, 10));
      const reason = new Error("left the page");
      leaving.abort(reason);
      assert.deepEqual(new Set(await Promise.all(left)), new Set([reason]));
    };
    const started = clock.now();
    let answering = false;
    const { client: queued } = mock((request) => (answering ? json({}) : unanswered(request)), { requestsPerSecond: 50 });
    await aborted(queued, 1000);
    answering = true;
    await queued.get("/network-stats/");
    const { client: holding } = mock(() => json(envelope("THROTTLED", "slow down"), 429, { "retry-after": "50" }), { maxRetries: 0 });
    await holding.get("/network-stats/").catch(() => undefined);
    await aborted(holding);
    const { client: retrying } = mock(() => json({}, 503));
    await aborted(retrying);
    assert.ok(clock.now() - started < 900, `${clock.now() - started} ms`);
  });

  it("gives the turn of a request aborted for the next one to that one", async () => {
    for (const keys of [20, 21]) {
      const { client, at } = mock(() => json({}), { requestsPerSecond: 20 });
      let typed = new AbortController();
      let answer: Promise<unknown> | undefined;
      let sent = 0;
      for (let key = 0; key < keys; key++) {
        typed.abort();
        typed = new AbortController();
        sent = clock.now();
        answer = client.get("/network-stats/", { signal: typed.signal });
        answer.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      await answer;
      const waited = (at.at(-1) ?? Number.NaN) - sent;
      assert.ok(waited < 250, `${waited} ms`);
      for (const [start, ms] of at.entries()) assert.ok(ms - (at[0] ?? Number.NaN) > 50 * start - 5, `start ${start} at ${ms} ms`);
    }
  });

  it("rejects an answer that is not JSON", async () => {
    const { client } = mock(() => new Response("<html>portal</html>", { status: 200 }));
    const error = await client.request("/network-stats/").catch((e) => e);
    assert.equal(error.code, "INVALID_JSON");
  });

  it("reports a timeout while the answer arrives as TIMEOUT, and lets an abort through", async () => {
    const failing = (cause: Error) => new Response(new ReadableStream({ start: (controller) => controller.error(cause) }), { status: 200 });
    const { client } = mock(() => failing(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    const timeout = await client.request("/network-stats/").catch((e) => e);
    assert.equal(timeout.code, "TIMEOUT");
    assert.equal(timeout.cause.name, "TimeoutError");
    const { client: aborted } = mock(() => failing(new DOMException("This operation was aborted", "AbortError")));
    const abort = await aborted.request("/network-stats/").catch((e) => e);
    assert.ok(!(abort instanceof TaoswapError));
    assert.equal(abort.name, "AbortError");
  });

  it("gives up at once, with the caller's own reason, on a request aborted while its answer arrives", async () => {
    const { client, calls } = mock((request) => stalled(request, () => request.signal.reason));
    const leaving = new AbortController();
    const left = client.get("/network-stats/", { signal: leaving.signal }).catch((e) => e);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reason = new Error("left the page");
    leaving.abort(reason);
    assert.equal(await left, reason);
    assert.equal(calls.length, 1);
  });

  it("gives that reason whatever ends the body of the aborted request, an error's included", async () => {
    for (const status of [200, 429, 503]) {
      const { client, calls } = mock((request) => stalled(request, ofTheRuntime, status), { maxRetryWaitSeconds: 0.5 });
      const leaving = new AbortController();
      const left = client.get("/network-stats/", { signal: leaving.signal }).catch((e) => e);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const reason = new Error("left the page");
      leaving.abort(reason);
      assert.equal(await left, reason, `HTTP ${status}`);
      if (status === 429) assert.equal((await client.get("/network-stats/").catch((e) => e)).code, "RATE_LIMITED", "the client stays held");
      assert.equal(calls.length, 1);
    }
  });

  it("retries an answer cut while it arrives, then rejects with its cause", async () => {
    const cut = new TypeError("terminated", { cause: new Error("other side closed") });
    const failing = () => new Response(new ReadableStream({ start: (controller) => controller.error(cut) }), { status: 200 });
    await withFakeClock(async () => {
      const { client, calls } = mock((_, call) => (call === 1 ? failing() : json({ id: 64 })));
      assert.deepEqual((await client.request("/v2/subnets/64/")).data, { id: 64 });
      assert.equal(calls.length, 2);
      const { client: unlucky } = mock(failing, { maxRetries: 1 });
      const error = await unlucky.request("/v2/subnets/64/").catch((e) => e);
      assert.equal(error.code, "NETWORK_ERROR");
      assert.match(error.message, /: fetch failed: terminated$/);
      assert.equal(error.cause.cause, cut);
    });
  });

  it("counts an answer still arriving as a request in flight", async () => {
    let end = () => {};
    const arriving = () =>
      new Response(
        new ReadableStream({
          start: (controller) => {
            end = () => {
              controller.enqueue(new TextEncoder().encode("{}"));
              controller.close();
            };
          },
        }),
        { status: 200 },
      );
    const { client, calls } = mock((_, call) => (call === 1 ? arriving() : json({})), { maxInFlight: 1 });
    const both = Promise.all([client.request("/v2/subnets/1/"), client.request("/v2/subnets/2/")]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls.length, 1);
    end();
    await both;
    assert.equal(calls.length, 2);
  });

  it("does not retry the API's own query timeout", async () => {
    const { client, calls } = mock(() => json(envelope("QUERY_TIMEOUT", "Narrow the filters"), 503));
    const error = await client.request("/trades/").catch((e) => e);
    assert.equal(error.code, "QUERY_TIMEOUT");
    assert.equal(calls.length, 1);
  });

  it("spaces request starts by the requested rate", async () => {
    const { client, calls } = mock(() => json({}), { requestsPerSecond: 20 });
    const started = Date.now();
    await Promise.all([1, 2, 3, 4, 5].map(() => client.request("/network-stats/")));
    assert.equal(calls.length, 5);
    assert.ok(Date.now() - started >= 190, "five starts at 20 per second span at least 200 ms");
  });

  it("caps the requests in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const { client } = mock(
      async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight--;
        return json({});
      },
      { maxInFlight: 2 },
    );
    await Promise.all(Array.from({ length: 8 }, () => client.request("/network-stats/")));
    assert.equal(peak, 2);
  });

  it("serializes untyped queries, joining lists with commas", async () => {
    const { client, calls } = mock(() => json([]));
    const { url } = await client.request("/v1/account-ledger/", {
      account: "5Abc",
      kinds: ["alpha_buy", "alpha_sell"],
      netuid: 0,
      skip: undefined,
    });
    assert.equal(url, "https://api.taoswap.org/v1/account-ledger/?account=5Abc&kinds=alpha_buy%2Calpha_sell&netuid=0");
    assert.equal(calls[0]?.url, url);
    assert.equal(calls[0]?.headers.get("accept"), "application/json");
  });

  it("refuses a path that would leave the base URL", () => {
    const client = new Taoswap();
    assert.throws(() => client.url("https://example.com/"), TypeError);
    assert.throws(() => client.url("//example.com/"), TypeError);
    assert.throws(() => client.url("/search/?q=64"), TypeError);
    assert.equal(client.url("/search/", { q: "a b" }), "https://api.taoswap.org/search/?q=a+b");
    assert.equal(new Taoswap({ baseUrl: "http://localhost:8000//" }).url("/search/"), "http://localhost:8000/search/");
  });

  it("encodes path values and adds the trailing slash", async () => {
    const { client, calls } = mock(() => json({}));
    await client.get("/v2/validators/{hotkey}/", { path: { hotkey: "5F/x?y#z" } });
    await client.request("/v2/subnets/64");
    assert.equal(calls[0]?.url, "https://api.taoswap.org/v2/validators/5F%2Fx%3Fy%23z/");
    assert.equal(calls[1]?.url, "https://api.taoswap.org/v2/subnets/64/");
    await assert.rejects(client.get("/v2/subnets/{netuid}/", { path: {} as { netuid: number } }), /needs the netuid path parameter/);
    await assert.rejects(client.get("/v2/validators/{hotkey}/", { path: { hotkey: ".." } }), /takes no "\.\." as hotkey/);
    await assert.rejects(client.get("/v2/validators/{hotkey}/", { path: { hotkey: "." } }), TypeError);
    assert.equal(calls.length, 2, "no dot segment was sent");
  });

  it("walks page and page_size", async () => {
    const pages: Record<string, unknown> = {
      "1": { results: [{ n: 1 }, { n: 2 }], pagination: { page: 1, page_size: 2, has_next: true } },
      "2": { results: [{ n: 3 }, { n: 4 }], pagination: { page: 2, page_size: 2, has_next: true } },
      "3": { results: [{ n: 5 }], pagination: { page: 3, page_size: 2, has_next: false } },
    };
    const { client, calls } = mock((request) => json(pages[new URL(request.url).searchParams.get("page") ?? "1"]));
    const rows = [];
    for await (const row of client.paginate("/v1/account-ledger/", { query: { account: "5Abc", page_size: 2 } })) rows.push(row);
    assert.deepEqual(
      rows.map((row) => (row as unknown as { n: number }).n),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      calls.map((request) => new URL(request.url).searchParams.get("page")),
      [null, "2", "3"],
    );
  });

  it("follows the trades cursor and stops at maxItems", async () => {
    const { client, calls } = mock((request) => {
      const before = new URL(request.url).searchParams.get("before");
      const block = before ? Number(before.split("-")[0]) : 100;
      return json({
        results: [{ block }, { block: block - 1 }],
        pagination: { page: 1, page_size: 2, has_next: true, next_before: `${block - 1}-7` },
      });
    });
    const blocks = [];
    for await (const trade of client.paginate("/trades/", { query: { netuid: 64, page_size: 2, page: 1 } }, { maxItems: 5 })) {
      blocks.push(trade.block);
    }
    assert.deepEqual(blocks, [100, 99, 99, 98, 98]);
    assert.equal(calls.length, 3);
    const last = new URL(calls[2]?.url ?? "").searchParams;
    assert.equal(last.get("before"), "98-7");
    assert.equal(last.get("page"), null);
  });

  it("follows the cursor of a list that has one, in the envelope that list is paged by", async () => {
    // Served as the API does: newest first, `after` naming the last row read, and `page` ignored beside it.
    const deposits = [5, 4, 3, 2, 1];
    const { client, calls } = mock((request) => {
      const { pathname, searchParams } = new URL(request.url);
      const after = searchParams.get("after");
      const page = after ? 1 : Number(searchParams.get("page") ?? 1);
      const start = after ? deposits.indexOf(Number(after)) + 1 : (page - 1) * 2;
      const rows = deposits.slice(start, start + 2);
      const next = start + 2 < deposits.length ? String(rows.at(-1)) : null;
      // One more arrives once the first page is out, and moves every page number.
      if (calls.length === 1) deposits.unshift(6);
      const paged = { page, page_size: 2, total_count: 5, has_next: next !== null, has_previous: false, next_cursor: next };
      if (pathname.startsWith("/v1/")) return json({ results: rows.map((n) => ({ n })), pagination: paged });
      return json({ delegators: rows.map((n) => ({ n })), delegators_pagination: paged });
    });
    const numbers = async (walk: AsyncIterable<unknown>) => {
      const rows: number[] = [];
      for await (const row of walk) rows.push((row as { n: number }).n);
      return rows;
    };
    const hotkey = "5GKH9FPPnWSUoeeTJp19wVtd84XqFW4pyK2ijV2GsFbhTrP1";
    const init = { path: { hotkey }, query: { page: 1, page_size: 2 } };
    assert.deepEqual(await numbers(client.paginate("/v1/beta-baskets/{hotkey}/deposits/", init)), [5, 4, 3, 2, 1]);
    assert.deepEqual(
      calls.map((request) => [new URL(request.url).searchParams.get("after"), new URL(request.url).searchParams.get("page")]),
      [
        [null, "1"],
        ["4", null],
        ["2", null],
      ],
    );
    const delegators = client.paginate("/v2/validators/{hotkey}/", init, { listKey: "delegators" });
    assert.deepEqual(await numbers(delegators), [6, 5, 4, 3, 2, 1], "a total that moved meanwhile cuts nothing");
    const resumed = { path: { hotkey }, query: { after: "4", page_size: 2 } };
    assert.deepEqual(await numbers(client.paginate("/v1/beta-baskets/{hotkey}/deposits/", resumed, { maxItems: 3 })), [3, 2, 1]);
  });

  it("throws LIST_TRUNCATED once the depth cap ends a walk early, unless allowTruncated", async () => {
    const { client } = mock((request) => {
      const page = Number(new URL(request.url).searchParams.get("page") ?? 1);
      const pagination = { page, page_size: 2, total_count: 7, reachable_count: 4, has_next: page < 2 };
      return json({ results: [{ n: page * 10 }, { n: page * 10 + 1 }], pagination });
    });
    const rows: unknown[] = [];
    const error = await (async () => {
      for await (const row of client.paginate("/v1/account-ledger/", { query: { account: "5Abc", page_size: 2 } })) rows.push(row);
    })().catch((e) => e);
    assert.equal(rows.length, 4, "every reachable row first");
    assert.equal(error.code, "LIST_TRUNCATED");
    assert.match(error.message, /after 4 of 7 rows/);
    const accepted = [];
    for await (const row of client.paginate("/v1/account-ledger/", { query: { account: "5Abc" } }, { allowTruncated: true }))
      accepted.push(row);
    assert.equal(accepted.length, 4);
  });

  it("flags a full last page at the cap when the totals are unknown", async () => {
    const results = Array.from({ length: 100 }, (_, n) => ({ n }));
    const { client } = mock(() => json({ results, pagination: { page: 101, page_size: 100, total_count: null, has_next: false } }));
    const walk = async () => {
      for await (const _ of client.paginate("/v1/account-ledger/", { query: { account: "5Abc", page: 101, page_size: 100 } }));
    };
    await assert.rejects(walk(), /LIST_TRUNCATED/);
  });

  it("caps the pages read and stops on a repeated cursor", async () => {
    const endless = (request: Request) => {
      const page = Number(new URL(request.url).searchParams.get("page") ?? 1);
      return json({ results: [{ page }], pagination: { page, has_next: true } });
    };
    const { client } = mock(endless, { requestsPerSecond: 100_000 });
    const quiet = [];
    for await (const row of client.paginate("/v2/subnets/{netuid}/validators/", { path: { netuid: 64 } }, { maxPages: 3 })) quiet.push(row);
    assert.equal(quiet.length, 3);
    const capped = async () => {
      for await (const _ of client.paginate("/v2/subnets/{netuid}/validators/", { path: { netuid: 64 } }));
    };
    await assert.rejects(capped(), /PAGE_LIMIT/);

    const stuck = { results: [{ id: 1 }], pagination: { has_next: true, truncated: false, next_before: "100-1" } };
    const { client: looping, calls } = mock(() => json(stuck));
    const walk = async () => {
      for await (const _ of looping.paginate("/trades/"));
    };
    await assert.rejects(walk(), /PAGINATION_STALLED/);
    assert.equal(calls.length, 2);
  });

  it("walks one list of /account-transactions/ by offset", async () => {
    const { client, calls } = mock((request) => {
      const params = new URL(request.url).searchParams;
      const offset = Number(params.get("offset") ?? 0);
      const limit = Number(params.get("limit"));
      const rows = Array.from({ length: Math.max(0, Math.min(limit, 5 - offset)) }, (_, n) => ({ n: offset + n }));
      return json({ stake_transfers: [], transfers: rows });
    });
    await assert.rejects(client.paginate("/account-transactions/", { query: { account: "5Abc" } }).next(), /listKey/);
    assert.equal(calls.length, 0, "refused before any request");
    const rows = [];
    for await (const row of client.paginate("/account-transactions/", { query: { account: "5Abc", limit: 2 } }, { listKey: "transfers" }))
      rows.push(row);
    assert.equal(rows.length, 5);
    assert.deepEqual(
      calls.map((request) => new URL(request.url).searchParams.get("offset")),
      [null, "2", "4"],
    );

    const full = Array.from({ length: 500 }, (_, n) => ({ n }));
    const { client: busy } = mock(() => json({ stake_transfers: [], transfers: full }));
    const walk = async () => {
      for await (const _ of busy.paginate(
        "/account-transactions/",
        { query: { account: "5Abc", limit: 500, offset: 9500 } },
        { listKey: "transfers" },
      ));
    };
    await assert.rejects(walk(), /LIST_TRUNCATED/);
  });

  it("steps the offset by the rows the server sends, whatever limit asks", async () => {
    const serve = (total: number) =>
      mock((request) => {
        const params = new URL(request.url).searchParams;
        const offset = Number(params.get("offset") ?? 0);
        const served = Math.min(Number(params.get("limit")), 3);
        const rows = Array.from({ length: Math.max(0, Math.min(served, total - offset)) }, (_, n) => ({ n: offset + n }));
        return json({ stake_transfers: [], transfers: rows });
      });
    for (const [total, offsets] of [
      [8, [null, "3", "6"]],
      [6, [null, "3", "6"]],
    ] as const) {
      const { client, calls } = serve(total);
      const rows = [];
      for await (const row of client.paginate(
        "/account-transactions/",
        { query: { account: "5Abc", limit: 1000 } },
        { listKey: "transfers" },
      ))
        rows.push(row);
      assert.equal(rows.length, total);
      assert.deepEqual(
        calls.map((request) => new URL(request.url).searchParams.get("offset")),
        offsets,
        "a short page or an empty one ends the walk",
      );
    }
  });

  it("reports a deprecated operation once per path", async () => {
    const notices: DeprecationNotice[] = [];
    const headers = { deprecation: "@1787961600", sunset: "Thu, 25 Feb 2027 00:00:00 GMT" };
    const { client } = mock(() => json({}, 200, headers), { onDeprecation: (notice) => notices.push(notice) });
    await client.request("/portfolio-income/", { account: "a" });
    await client.request("/portfolio-income/", { account: "b" });
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.sunset, "Thu, 25 Feb 2027 00:00:00 GMT");
    assert.equal(notices[0]?.url, "https://api.taoswap.org/portfolio-income/?account=a");
  });

  it("warns of a deprecated operation without the account it was asked for", async (t) => {
    const warned = t.mock.method(console, "warn", () => {});
    const { client } = mock(() => json({}, 200, { deprecation: "@1787961600" }));
    await client.request("/portfolio-income/", { account: "5Abc" });
    assert.deepEqual(
      warned.mock.calls.map((call) => call.arguments),
      [["taoswap: https://api.taoswap.org/portfolio-income/ is deprecated. See https://api.taoswap.org/changelog/"]],
    );
  });
});
