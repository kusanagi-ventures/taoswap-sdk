import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TaoswapError } from "taoswap";
import { Upstream, type UpstreamOptions } from "../src/upstream.ts";
import { json } from "./helpers.ts";

const API = "https://api.taoswap.org";

/** An Upstream on a mocked API and a clock of its own; `hold` keeps every API answer back until `release`. */
function harness(options: UpstreamOptions = {}, answer: (request: Request) => Response = () => json({ ok: true })) {
  let time = 0;
  let open = Promise.resolve();
  let release = () => {};
  const calls: string[] = [];
  const upstream = new Upstream({
    requestsPerSecond: 1000,
    now: () => time,
    ...options,
    fetch: async (request) => {
      calls.push(new URL(request.url).pathname + new URL(request.url).search);
      await open;
      return answer(request);
    },
  });
  return {
    upstream,
    calls,
    get: (path: string, signal?: AbortSignal) => upstream.fetch(new Request(`${API}${path}`, signal ? { signal } : {})),
    advance: (seconds: number) => {
      time += seconds * 1000;
    },
    hold: () => {
      open = new Promise((resolve) => {
        release = resolve;
      });
    },
    release: () => release(),
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition(); tries++) {
    assert.ok(tries < 500, "the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("upstream", () => {
  it("keeps an answer for its route's cache time at the API: 2 minutes for subnets, 10 for the TAO price, else 15 seconds", async () => {
    const api = harness();
    const routes = { "/v2/subnets/": 120, "/subnets/": 120, "/price-history/?limit=3": 600, "/v2/subnets/64/": 15, "/metagraph/64/": 15 };
    for (const [path, seconds] of Object.entries(routes)) {
      const before = api.calls.length;
      await api.get(path);
      api.advance(seconds - 1);
      assert.deepEqual(await (await api.get(path)).json(), { ok: true });
      assert.equal(api.calls.length, before + 1, `${path} answered from the cache within ${seconds} seconds`);
      api.advance(2);
      await api.get(path);
      assert.equal(api.calls.length, before + 2, `${path} asked again after ${seconds} seconds`);
    }
  });

  it("keeps only successful JSON answers, never a 429 or an error", async () => {
    const answers: Record<string, () => Response> = {
      "/limited/": () =>
        new Response('{"code":"RATE_LIMITED"}', { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }),
      "/failed/": () => json({ code: "INTERNAL_ERROR" }, 500),
      "/missing/": () => json({ code: "RESOURCE_NOT_FOUND" }, 404),
      "/page/": () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
      "/broken/": () => new Response("{not json", { headers: { "content-type": "application/json" } }),
      "/good/": () => json({ ok: true }),
    };
    const api = harness({}, (request) => (answers[new URL(request.url).pathname] ?? (() => json({}, 418)))());
    for (const path of Object.keys(answers)) {
      const first = await api.get(path);
      const second = await api.get(path);
      assert.equal(second.status, first.status, path);
      assert.equal(await second.text(), await first.text(), path);
    }
    assert.deepEqual(
      api.calls.filter((path) => path === "/good/"),
      ["/good/"],
    );
    assert.equal(api.calls.length, 11);
    assert.equal((await api.get("/limited/")).headers.get("retry-after"), "1");
  });

  it("joins identical requests in flight into one, whatever the order of their query", async () => {
    const api = harness();
    api.hold();
    const first = api.get("/trades/?netuid=64&page_size=5");
    const second = api.get("/trades/?page_size=5&netuid=64");
    await until(() => api.calls.length === 1);
    api.release();
    assert.deepEqual(await Promise.all([(await first).json(), (await second).json()]), [{ ok: true }, { ok: true }]);
    assert.equal(api.calls.length, 1);
  });

  it("lets a caller give up without cutting the shared request short, and drops a queued request no caller waits for", async () => {
    const api = harness({ maxInFlight: 1 });
    api.hold();
    const leaving = new AbortController();
    const left = api.get("/v2/subnets/1/", leaving.signal);
    const stays = api.get("/v2/subnets/1/");
    await until(() => api.calls.length === 1);
    const queued = new AbortController();
    const dropped = api.get("/v2/subnets/2/", queued.signal);
    await until(() => api.upstream.queued === 1);
    leaving.abort();
    queued.abort();
    await assert.rejects(left, { name: "AbortError" });
    await assert.rejects(dropped, { name: "AbortError" });
    assert.equal(api.upstream.queued, 0);
    api.release();
    assert.deepEqual(await (await stays).json(), { ok: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(api.calls, ["/v2/subnets/1/"]);
  });

  it("fails at once as BUSY past its queue, saying when to retry", async () => {
    const api = harness({ maxInFlight: 1, maxQueued: 1, requestsPerSecond: 4 });
    api.hold();
    const running = api.get("/v2/subnets/1/");
    await until(() => api.calls.length === 1);
    const waiting = api.get("/v2/subnets/2/");
    await until(() => api.upstream.queued === 1);
    await assert.rejects(api.get("/v2/subnets/3/"), (error: unknown) => {
      assert.ok(error instanceof TaoswapError);
      assert.equal(error.code, "BUSY");
      assert.equal(error.retryAfter, 1);
      assert.match(error.message, /busy, retry in 1 second: the queue of requests to the API is full, at 1$/);
      return true;
    });
    const cached = api.get("/v2/subnets/1/");
    api.release();
    await Promise.all([running, waiting, cached]);
    assert.deepEqual(api.calls, ["/v2/subnets/1/", "/v2/subnets/2/"]);
  });

  it("with a queue of 0, takes a request that starts at once and refuses the one that would wait", async () => {
    const api = harness({ maxInFlight: 1, maxQueued: 0 });
    api.hold();
    const running = api.get("/v2/subnets/1/");
    await until(() => api.calls.length === 1);
    await assert.rejects(api.get("/v2/subnets/2/"), (error: unknown) => error instanceof TaoswapError && error.code === "BUSY");
    api.release();
    assert.deepEqual(await (await running).json(), { ok: true });
    assert.deepEqual(api.calls, ["/v2/subnets/1/"]);
  });

  it("forgets the least recently used answers past its bounds in entries and bytes", async () => {
    const api = harness({ maxEntries: 2, maxBytes: 4000 }, (request) =>
      json({ padding: request.url.includes("/large/") ? "x".repeat(1200) : "" }),
    );
    for (const path of ["/a/", "/b/", "/a/", "/c/", "/a/", "/b/"]) await api.get(path);
    assert.deepEqual(api.calls, ["/a/", "/b/", "/c/", "/b/"]);
    await api.get("/large/");
    await api.get("/large/");
    assert.deepEqual(api.calls.slice(4), ["/large/", "/large/"], "an answer over a quarter of the bytes is not kept");
  });
});
