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

  it("keeps only successful JSON answers, never an error", async () => {
    const answers: Record<string, () => Response> = {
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
    assert.equal(api.calls.length, 9);
  });

  it("asks anew, and for each caller, for an answer about one account", async () => {
    const account = "5CszMVts9ueMUSKdAwLFSLT7u4oyxN7fUBpo8Z3ETw1ggMUV";
    const hash = `0x${"ab".repeat(32)}`;
    const api = harness();
    for (const path of [
      `/portfolio-balance/?account=${account}`,
      `/portfolio-balance/?accounts=${account}%2C${account}`,
      `/v2/validators/${account}/`,
      `/search/?limit=5&q=${hash}`,
      `/swaps/bridge/?evm_address=0x${"ab".repeat(20)}`,
      `/extrinsics/${hash}/`,
      "/v2/extrinsics/9806800-18/",
      "/blocks/9806800/events/?extrinsic_idx=18",
      "/events/9806800-42/",
      "/metagraph/64/weights/?top=5&uid=12",
      "/v1/lending/events/?position=9750812-31",
    ]) {
      const before = api.calls.length;
      api.hold();
      const together = [api.get(path), api.get(path)];
      await until(() => api.calls.length === before + 2);
      api.release();
      for (const reply of await Promise.all(together)) assert.deepEqual(await reply.json(), { ok: true });
      await api.get(path);
      assert.equal(api.calls.length, before + 3, path);
    }
    for (const path of ["/blocks/9806800/", "/events/?netuid=64", "/metagraph/64/weights/", "/search/?q=Chutes", "/v2/subnets/64/"]) {
      const before = api.calls.length;
      await api.get(path);
      await api.get(path);
      assert.equal(api.calls.length, before + 1, path);
    }
  });

  const limited = (seconds: number) => new Response("{}", { status: 429, headers: { "retry-after": String(seconds) } });
  const wasLimited = (status: number, retryAfter: number) => (error: unknown) => {
    assert.ok(error instanceof TaoswapError);
    assert.deepEqual([error.status, error.code, error.retryAfter], [status, "RATE_LIMITED", retryAfter]);
    return true;
  };

  it("waits out a 429 and asks once more, every new request waiting with it while the answers kept are served", async () => {
    let refusals = 1;
    const api = harness({}, () => (api.calls.length > 1 && refusals-- > 0 ? limited(1) : json({ ok: true })));
    await api.get("/kept/");
    const started = performance.now();
    const refused = api.get("/refused/");
    await until(() => refusals === 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const waiting = api.get("/waiting/");
    assert.deepEqual(await (await api.get("/kept/")).json(), { ok: true });
    assert.deepEqual(api.calls, ["/kept/", "/refused/"]);
    for (const reply of await Promise.all([refused, waiting])) assert.deepEqual(await reply.json(), { ok: true });
    assert.ok(performance.now() - started >= 990);
    assert.deepEqual(api.calls.slice(2).sort(), ["/refused/", "/waiting/"]);
  });

  it("fails at once, and sends nothing, while a 429 asks for a longer wait than it makes, the answers kept still served", async () => {
    const api = harness({}, () => (api.calls.length > 1 ? limited(60) : json({ ok: true })));
    await api.get("/kept/");
    await assert.rejects(api.get("/refused/"), wasLimited(429, 60));
    await assert.rejects(api.get("/other/"), wasLimited(0, 60));
    assert.deepEqual(await (await api.get("/kept/")).json(), { ok: true });
    assert.deepEqual(api.calls, ["/kept/", "/refused/"]);
  });

  it("fails the requests already waiting, and each new one, at once when a long wait is asked, whatever its pace", async () => {
    const api = harness({ requestsPerSecond: 1, maxInFlight: 1 }, () => limited(60));
    api.hold();
    const refused = assert.rejects(api.get("/refused/"), wasLimited(429, 60));
    await until(() => api.calls.length === 1);
    const waiting = ["/a/", "/b/", "/c/"].map((path) => assert.rejects(api.get(path), wasLimited(0, 60)));
    const started = performance.now();
    api.release();
    await Promise.all([refused, ...waiting]);
    for (const path of ["/d/", "/e/"]) await assert.rejects(api.get(path), wasLimited(0, 60));
    assert.ok(performance.now() - started < 900);
    assert.equal(api.upstream.queued, 0);
    assert.deepEqual(api.calls, ["/refused/"]);
  });

  it("waits out the longer hold that another request's 429 sets meanwhile", async () => {
    const sent: number[] = [];
    const started = performance.now();
    const upstream = new Upstream({
      requestsPerSecond: 1000,
      fetch: async (request) => {
        sent.push(performance.now() - started);
        if (sent.length > 2) return json({ ok: true });
        // Both are in flight when the first is refused.
        await new Promise((resolve) => setTimeout(resolve, request.url.endsWith("/late/") ? 500 : 50));
        return limited(1);
      },
    });
    const replies = await Promise.all(["/first/", "/late/"].map((path) => upstream.fetch(new Request(`${API}${path}`))));
    for (const reply of replies) assert.equal(reply.status, 200);
    assert.ok((sent[2] ?? 0) >= 1490, `sent again after ${sent[2]} ms`);
  });

  it("holds for an hour at most, whatever the header says, and for a second when it names no number", async () => {
    const cases: [string, number][] = [
      ["Infinity", 3600],
      ["1e999", 3600],
      ["soon", 1],
      ["-5", 1],
    ];
    await Promise.all(
      cases.map(([header, seconds]) => {
        const upstream = new Upstream({ fetch: async () => new Response("{}", { status: 429, headers: { "retry-after": header } }) });
        return assert.rejects(upstream.fetch(new Request(`${API}/v2/subnets/`)), wasLimited(429, seconds), header);
      }),
    );
  });

  it("rejects an answer cut while it arrives as fetch rejects a failed request, for the client to try again", async () => {
    const cut = new TypeError("terminated");
    const upstream = new Upstream({
      fetch: async () => new Response(new ReadableStream({ start: (controller) => controller.error(cut) })),
    });
    await assert.rejects(upstream.fetch(new Request(`${API}/v2/subnets/`)), { name: "TypeError", message: "fetch failed", cause: cut });
  });

  it("reads an answer up to its bound, and stops one without an end there", async () => {
    let sent = 0;
    let cancelled = false;
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull: (controller) => {
          sent += 1024;
          controller.enqueue(new Uint8Array(1024).fill(32));
        },
        cancel: () => {
          cancelled = true;
        },
      });
    const headers = { "content-type": "application/json" };
    const api = harness({ maxAnswerBytes: 10_000 }, (request) => {
      if (request.url.endsWith("/endless/")) return new Response(endless(), { headers });
      return new Response(JSON.stringify("x".repeat(request.url.endsWith("/whole/") ? 9_998 : 9_999)), { headers });
    });
    assert.equal((await (await api.get("/whole/")).text()).length, 10_000);
    for (const path of ["/over/", "/endless/"])
      await assert.rejects(api.get(path), (error: unknown) => {
        assert.ok(error instanceof TaoswapError);
        assert.deepEqual([error.status, error.code], [200, "ANSWER_TOO_LARGE"]);
        assert.match(error.message, /the answer passes 10,000 bytes, more than this server reads: narrow the query/);
        return true;
      });
    assert.ok(cancelled && sent < 50_000, `${sent} bytes read`);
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
