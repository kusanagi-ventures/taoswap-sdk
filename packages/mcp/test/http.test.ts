import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Taoswap } from "taoswap";
import { clientKey, createHttpServer, type HttpOptions } from "../src/http.ts";
import { clientLabel, KNOWN_CLIENTS, MAX_CLIENT_NAMES, MAX_REMEMBERED_ADDRESSES, Metrics } from "../src/metrics.ts";
import { CLIENT_OPTIONS, createServer } from "../src/server.ts";
import { Upstream, type UpstreamOptions, upstreamClient } from "../src/upstream.ts";
import { connect, example, json, manifest, schema } from "./helpers.ts";

type Reply = { status: number; headers: IncomingHttpHeaders; text: string };
type Message = {
  id?: unknown;
  result?: Record<string, unknown> & { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean };
  error?: { code: number; message: string };
};

const LEGACY = { "mcp-protocol-version": "2025-11-25" };
const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const modern = (method: string, name?: string) => ({
  "mcp-protocol-version": "2026-07-28",
  "mcp-method": method,
  ...(name ? { "mcp-name": name } : {}),
});
const subnetCall = (id: number, netuid: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "get_subnet", arguments: { netuid }, _meta },
});
const listCall = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list", params: { _meta } });
/** A 2025-11-25 client's call, which the server answers on a stream it opens at once. */
const legacyCall = (id: number, netuid: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "get_subnet", arguments: { netuid } },
});

/** An HTTP server on a free local port, whose upstream answers from `answer` and counts the requests that reach the API. */
async function serve(
  options: Partial<HttpOptions> = {},
  upstreamOptions: UpstreamOptions = {},
  answer = () => json(example("/v2/subnets/{netuid}/")),
) {
  let open = Promise.resolve();
  let release = () => {};
  const calls: string[] = [];
  let arrivals = 0;
  const metrics = options.metrics ? { metrics: options.metrics } : {};
  const upstream = new Upstream({
    requestsPerSecond: 1000,
    ...upstreamOptions,
    ...metrics,
    fetch: async (request) => {
      calls.push(request.url);
      await open;
      return answer();
    },
  });
  const client = new Taoswap({
    ...CLIENT_OPTIONS,
    requestsPerSecond: Number.POSITIVE_INFINITY,
    maxInFlight: Number.POSITIVE_INFINITY,
    fetch: (request) => {
      arrivals++;
      return upstream.fetch(request);
    },
  });
  const server = createHttpServer({ factory: () => createServer({ client, schema, manifest, ...metrics }), ...options });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    upstream,
    calls,
    arrivals: () => arrivals,
    hold: () => {
      open = new Promise((resolve) => {
        release = resolve;
      });
    },
    release: () => release(),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function send(
  port: number,
  init: { method?: string; path?: string; headers?: Record<string, string>; body?: string | string[] },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, method: init.method ?? "GET", path: init.path ?? "/mcp", headers: init.headers, agent: false },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text }));
      },
    );
    request.on("error", reject);
    const parts = typeof init.body === "string" ? [init.body] : (init.body ?? []);
    for (const part of parts.slice(0, -1)) request.write(part);
    request.end(parts.at(-1));
  });
}

function post(port: number, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return send(port, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

/** The JSON-RPC message of an answer, sent as JSON or as the last event of a stream. */
function message(reply: Reply): Message {
  if (!String(reply.headers["content-type"]).startsWith("text/event-stream")) return JSON.parse(reply.text) as Message;
  const events = reply.text.split("\n").filter((line) => line.startsWith("data: "));
  return JSON.parse(events.at(-1)?.slice(6) ?? "null") as Message;
}

const textOf = (reply: Reply) =>
  message(reply)
    .result?.content?.map((part) => part.text)
    .join("\n") ?? "";

async function toolNames(): Promise<string[]> {
  const session = await connect(createServer({ client: new Taoswap({ fetch: async () => json({}) }), schema, manifest }));
  const names = (await session.listTools()).map((tool) => tool.name);
  await session.close();
  return names;
}

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition(); tries++) {
    assert.ok(tries < 500, "the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("Streamable HTTP", () => {
  it("serves a 2025-11-25 client: initialize, then tools/list and tools/call on requests of their own", async () => {
    const http = await serve();
    const init = message(
      await post(http.port, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "http-test", version: "0" } },
      }),
    );
    assert.equal(init.result?.protocolVersion, "2025-11-25");
    assert.equal((init.result?.serverInfo as { name?: string } | undefined)?.name, "taoswap");
    assert.equal((await post(http.port, { jsonrpc: "2.0", method: "notifications/initialized" }, LEGACY)).status, 202);
    const list = message(await post(http.port, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, LEGACY));
    assert.deepEqual(
      list.result?.tools?.map((tool) => tool.name),
      await toolNames(),
    );
    const call = await post(
      http.port,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_subnet", arguments: { netuid: 64 } } },
      LEGACY,
    );
    assert.match(textOf(call), /^GET https:\/\/api\.taoswap\.org\/v2\/subnets\/64\/\?omit=/);
    assert.equal(http.calls.length, 1);
    await http.close();
  });

  it("serves a 2026-07-28 client, whose requests carry the protocol in _meta, without a handshake", async () => {
    const http = await serve();
    const list = await post(http.port, listCall(1), modern("tools/list"));
    assert.equal(list.status, 200);
    assert.match(String(list.headers["content-type"]), /^application\/json/);
    assert.deepEqual(
      message(list).result?.tools?.map((tool) => tool.name),
      await toolNames(),
    );
    const call = await post(http.port, subnetCall(2, 64), modern("tools/call", "get_subnet"));
    assert.equal(message(call).id, 2);
    assert.match(textOf(call), /^GET https:\/\/api\.taoswap\.org\/v2\/subnets\/64\/\?omit=/);
    await http.close();
  });

  it("answers a second identical call from its cache, without a request to the API", async () => {
    const http = await serve();
    const first = textOf(await post(http.port, subnetCall(1, 64), modern("tools/call", "get_subnet")));
    const second = textOf(await post(http.port, subnetCall(2, 64), modern("tools/call", "get_subnet")));
    assert.equal(second, first);
    assert.equal(http.calls.length, 1);
    await post(http.port, subnetCall(3, 65), modern("tools/call", "get_subnet"));
    assert.equal(http.calls.length, 2);
    await http.close();
  });

  it("joins concurrent identical calls into one request to the API", async () => {
    const http = await serve();
    http.hold();
    const calls = [1, 2].map((id) => post(http.port, subnetCall(id, 64), modern("tools/call", "get_subnet")));
    await until(() => http.arrivals() === 2);
    http.release();
    const [first, second] = await Promise.all(calls);
    assert.ok(first && second);
    assert.match(textOf(first), /^GET https:\/\/api\.taoswap\.org\/v2\/subnets\/64\//);
    assert.equal(textOf(second), textOf(first));
    assert.equal(http.calls.length, 1);
    await http.close();
  });

  it("answers busy, with the seconds to wait, once too many requests wait for the API", async () => {
    const http = await serve({}, { maxInFlight: 1, maxQueued: 1, requestsPerSecond: 4 });
    http.hold();
    const running = post(http.port, subnetCall(1, 1), modern("tools/call", "get_subnet"));
    await until(() => http.calls.length === 1);
    const waiting = post(http.port, subnetCall(2, 2), modern("tools/call", "get_subnet"));
    await until(() => http.upstream.queued === 1);
    const busy = await post(http.port, subnetCall(3, 3), modern("tools/call", "get_subnet"));
    assert.equal(message(busy).result?.isError, true);
    assert.match(textOf(busy), /^Failed: BUSY on GET https:\/\/api\.taoswap\.org\/v2\/subnets\/3\/.*: busy, retry in 1 second: /);
    http.release();
    for (const reply of await Promise.all([running, waiting])) assert.notEqual(message(reply).result?.isError, true);
    await http.close();
  });

  it("limits each address with a token bucket, answering 429 with Retry-After", async () => {
    let time = 0;
    const http = await serve({ ratePerIp: 2, now: () => time });
    assert.equal((await post(http.port, listCall(1), modern("tools/list"))).status, 200);
    assert.equal((await post(http.port, listCall(2), modern("tools/list"))).status, 200);
    const refused = await post(http.port, listCall(3), modern("tools/list"));
    assert.equal(refused.status, 429);
    assert.equal(refused.headers["retry-after"], "30");
    assert.match(JSON.parse(refused.text).error.message, /^Too Many Requests: over 2 a minute from this address, retry in 30 seconds$/);
    time += 30_000;
    assert.equal((await post(http.port, listCall(4), modern("tools/list"))).status, 200);
    await http.close();
  });

  it("counts X-Forwarded-For only behind a proxy it is told to trust, and then only the entry the proxy wrote", async () => {
    const direct = await serve({ ratePerIp: 1 });
    assert.equal((await post(direct.port, listCall(1), { ...modern("tools/list"), "x-forwarded-for": "192.0.2.1" })).status, 200);
    assert.equal((await post(direct.port, listCall(2), { ...modern("tools/list"), "x-forwarded-for": "192.0.2.2" })).status, 429);
    await direct.close();

    const proxied = await serve({ ratePerIp: 1, trustProxy: 1 });
    assert.equal((await post(proxied.port, listCall(1), { ...modern("tools/list"), "x-forwarded-for": "192.0.2.1" })).status, 200);
    assert.equal((await post(proxied.port, listCall(2), { ...modern("tools/list"), "x-forwarded-for": "192.0.2.2" })).status, 200);
    const forged = await post(proxied.port, listCall(3), { ...modern("tools/list"), "x-forwarded-for": "203.0.113.7, 192.0.2.1" });
    assert.equal(forged.status, 429);
    await proxied.close();
  });

  it("limits an IPv4 address alone and an IPv6 one with the rest of its /64", () => {
    assert.equal(clientKey("192.0.2.1"), "192.0.2.1");
    assert.equal(clientKey("::ffff:192.0.2.1"), "192.0.2.1");
    assert.equal(clientKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
    assert.equal(clientKey("2001:0db8:0001:0002::9"), "2001:db8:1:2::/64");
    assert.equal(clientKey("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(clientKey("::1"), "0:0:0:0::/64");
  });

  it("refuses a body over 64 KiB with 413, declared or not", async () => {
    const http = await serve();
    const body = JSON.stringify({ ...listCall(1), padding: "x".repeat(70_000) });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...modern("tools/list") };
    const declared = await send(http.port, { method: "POST", headers, body });
    assert.equal(declared.status, 413);
    assert.match(JSON.parse(declared.text).error.message, /^Payload Too Large/);
    const streamed = await send(http.port, { method: "POST", headers, body: [body.slice(0, 40_000), body.slice(40_000)] });
    assert.equal(streamed.status, 413);
    assert.equal(http.calls.length, 0);
    await http.close();
  });

  it("caps the requests in progress per address, with 429, and in all, with 503", async () => {
    const http = await serve({ concurrentPerIp: 1, concurrent: 2, trustProxy: 1 });
    http.hold();
    const from = (address: string) => ({ ...modern("tools/call", "get_subnet"), "x-forwarded-for": address });
    const first = post(http.port, subnetCall(1, 1), from("192.0.2.1"));
    await until(() => http.calls.length === 1);
    const again = await post(http.port, subnetCall(2, 2), from("192.0.2.1"));
    assert.equal(again.status, 429);
    assert.equal(again.headers["retry-after"], "1");
    const other = post(http.port, subnetCall(3, 3), from("192.0.2.2"));
    await until(() => http.calls.length === 2);
    const third = await post(http.port, subnetCall(4, 4), from("192.0.2.3"));
    assert.equal(third.status, 503);
    assert.equal(third.headers["retry-after"], "1");
    http.release();
    for (const reply of await Promise.all([first, other])) assert.equal(reply.status, 200);
    await http.close();
  });

  it("counts each message of a batch as a request, and takes no more of them than an address may have at once", async () => {
    let time = 0;
    const http = await serve({ ratePerIp: 5, concurrentPerIp: 3, now: () => time });
    const batch = (size: number) =>
      post(
        http.port,
        Array.from({ length: size }, (_, n) => legacyCall(n + 1, n + 1)),
        LEGACY,
      );
    const served = await batch(3);
    assert.equal(served.status, 200);
    assert.equal(served.text.match(/^data: /gm)?.length, 3);
    const tooOften = await batch(3);
    assert.equal(tooOften.status, 429);
    assert.equal(tooOften.headers["retry-after"], "24");
    time += 24_000;
    assert.equal((await batch(3)).status, 200, "the wait it was told is enough");
    time += 60_000;
    const tooMany = await batch(4);
    assert.equal(tooMany.status, 400);
    assert.match(JSON.parse(tooMany.text).error.message, /^Bad Request: a batch of 4 messages, over the 3 an address may send at once$/);
    const marked = {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...LEGACY },
    };
    const hidden = await send(http.port, { ...marked, body: `\ufeff${JSON.stringify([1, 2, 3, 4].map((n) => legacyCall(n, n)))}` });
    assert.equal(hidden.status, 400, "a byte order mark hides no batch");
    assert.match(JSON.parse(hidden.text).error.message, /a batch of 4 messages/);
    assert.equal(http.calls.length, 3);
    http.hold();
    time += 60_000;
    const running = post(http.port, subnetCall(1, 9), modern("tools/call", "get_subnet"));
    await until(() => http.calls.length === 4);
    assert.equal((await batch(3)).status, 429);
    http.release();
    assert.equal((await running).status, 200);
    assert.equal((await batch(3)).status, 200, "the messages refused hold no place");
    await http.close();
  });

  it("serves a message under a byte order mark, and answers 400 to a body that is not JSON", async () => {
    const http = await serve();
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...modern("tools/list") };
    const marked = await send(http.port, { method: "POST", headers, body: `\ufeff${JSON.stringify(listCall(1))}` });
    assert.equal(marked.status, 200);
    assert.equal(message(marked).id, 1);
    for (const body of ["{not json", ""]) {
      const refused = await send(http.port, { method: "POST", headers, body });
      assert.equal(refused.status, 400, body);
      assert.equal(JSON.parse(refused.text).error.code, -32700, body);
    }
    await http.close();
  });

  it("drops what a client that hangs up still waits for at the API, whatever its protocol", async () => {
    const metrics = new Metrics("0");
    const http = await serve({ metrics }, { maxInFlight: 1 });
    http.hold();
    const running = post(http.port, subnetCall(1, 1), modern("tools/call", "get_subnet"));
    await until(() => http.calls.length === 1);
    const calls: [unknown, Record<string, string>][] = [
      [subnetCall(2, 2), modern("tools/call", "get_subnet")],
      [[legacyCall(3, 3), legacyCall(4, 4)], LEGACY],
    ];
    for (const [body, protocol] of calls) {
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...protocol };
      const leaving = httpRequest({ host: "127.0.0.1", port: http.port, method: "POST", path: "/mcp", headers, agent: false });
      leaving.on("error", () => undefined);
      leaving.end(JSON.stringify(body));
      await until(() => http.upstream.queued === [body].flat().length);
      leaving.destroy();
      await until(() => http.upstream.queued === 0);
    }
    http.release();
    assert.equal((await running).status, 200);
    assert.equal(http.calls.length, 1);
    const lines = metrics.render().split("\n");
    for (const line of [
      '{tool="get_subnet",outcome="cancelled"} 3',
      '{tool="get_subnet",outcome="ok"} 1',
      '{tool="get_subnet",outcome="error"} 0',
    ])
      assert.ok(lines.includes(`taoswap_mcp_tool_calls_total${line}`), line);
    await http.close();
  });

  it("gives none of its places to a request whose body has not arrived, and stops waiting for it", async () => {
    const http = await serve({ concurrent: 1, concurrentPerIp: 2, bodyTimeoutMs: 150 });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": "500" };
    const slow = new Promise<Reply>((resolve, reject) => {
      const request = httpRequest(
        { host: "127.0.0.1", port: http.port, method: "POST", path: "/mcp", headers, agent: false },
        (response) => {
          let text = "";
          response.on("data", (chunk) => {
            text += chunk;
          });
          response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text }));
        },
      );
      request.on("error", reject);
      request.write('{"jsonrpc":');
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await post(http.port, listCall(1), modern("tools/list"))).status, 200);
    const cut = await slow;
    assert.equal(cut.status, 408);
    assert.equal(cut.headers.connection, "close");
    assert.match(JSON.parse(cut.text).error.message, /^Request Timeout: the body must arrive within 0\.15 seconds$/);
    await http.close();
  });

  it("refuses a browser Origin or a Host it does not know, against DNS rebinding", async () => {
    const http = await serve({ allowedHosts: ["localhost", "127.0.0.1", "[::1]"] });
    const origin = await post(http.port, listCall(1), { ...modern("tools/list"), origin: "http://evil.example" });
    assert.equal(origin.status, 403);
    assert.match(JSON.parse(origin.text).error.message, /Invalid Origin: evil\.example/);
    const host = await post(http.port, listCall(2), { ...modern("tools/list"), host: "evil.example:8080" });
    assert.equal(host.status, 403);
    assert.match(JSON.parse(host.text).error.message, /Invalid Host: evil\.example/);
    assert.equal((await post(http.port, listCall(3), { ...modern("tools/list"), origin: "http://localhost:6274" })).status, 200);
    await http.close();
  });

  it("serves Prometheus counters at /metrics when given metrics, and nothing there otherwise", async () => {
    const plain = await serve();
    assert.equal((await send(plain.port, { path: "/metrics" })).status, 404);
    await plain.close();

    const metrics = new Metrics("9.9.9");
    const http = await serve({ metrics, ratePerIp: 5 });
    const initialize = (id: number, name: unknown) => ({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1" } },
    });
    assert.equal((await post(http.port, initialize(1, "Claude Code"))).status, 200);
    assert.equal((await post(http.port, initialize(2, 'evil"\nname'))).status, 200);
    const discover = {
      jsonrpc: "2.0",
      id: 3,
      method: "server/discover",
      params: { _meta: { ..._meta, "io.modelcontextprotocol/clientInfo": { name: "Codex", version: "1" } } },
    };
    assert.equal((await post(http.port, discover, modern("server/discover"))).status, 200);
    await post(http.port, subnetCall(4, 64), modern("tools/call", "get_subnet"));
    await post(
      http.port,
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fetch", arguments: { id: "nope" }, _meta } },
      modern("tools/call", "fetch"),
    );
    assert.equal((await post(http.port, listCall(6), modern("tools/list"))).status, 429);

    const reply = await send(http.port, { path: "/metrics" });
    assert.equal(reply.status, 200);
    assert.match(String(reply.headers["content-type"]), /^text\/plain; version=0\.0\.4/);
    const lines = reply.text.split("\n");
    for (const line of [
      'taoswap_mcp_info{version="9.9.9"} 1',
      'taoswap_mcp_connections_total{client="claude-code"} 1',
      'taoswap_mcp_connections_total{client="evil-name"} 1',
      'taoswap_mcp_connections_total{client="codex"} 1',
      'taoswap_mcp_connections_total{client="claude-ai"} 0',
      'taoswap_mcp_connections_total{client="other"} 0',
      'taoswap_mcp_client_tool_calls_total{client="codex",tool="get_subnet"} 1',
      'taoswap_mcp_client_tool_calls_total{client="codex",tool="fetch"} 1',
      'taoswap_mcp_client_tool_calls_total{client="claude-code",tool="get_subnet"} 0',
      'taoswap_mcp_requests_total{method="initialize",status="200"} 2',
      'taoswap_mcp_requests_total{method="server/discover",status="200"} 1',
      'taoswap_mcp_requests_total{method="tools/call",status="200"} 2',
      'taoswap_mcp_requests_total{method="unread",status="429"} 1',
      'taoswap_mcp_tool_calls_total{tool="get_subnet",outcome="ok"} 1',
      'taoswap_mcp_tool_calls_total{tool="fetch",outcome="error"} 1',
      'taoswap_mcp_tool_seconds_count{tool="get_subnet"} 1',
      'taoswap_mcp_tool_seconds_bucket{tool="get_subnet",le="+Inf"} 1',
      'taoswap_mcp_upstream_requests_total{result="sent"} 1',
      'taoswap_mcp_upstream_requests_total{result="busy"} 0',
      'taoswap_mcp_tool_calls_total{tool="get_subnet",outcome="failed"} 0',
      'taoswap_mcp_tool_seconds_count{tool="search"} 0',
      'taoswap_mcp_searches_total{kind="hash",found="entities"} 0',
      "taoswap_mcp_upstream_queued 0",
    ])
      assert.ok(lines.includes(line), `${line} in\n${reply.text}`);
    assert.equal((await send(http.port, { path: "/metrics", method: "POST" })).status, 405);
    await http.close();
  });

  it("counts at most a fixed number of client names, and the rest as other", () => {
    const metrics = new Metrics("0");
    for (let n = 0; n <= MAX_CLIENT_NAMES + 5; n++) metrics.connection(`client ${n}`);
    metrics.connection(undefined);
    const rendered = metrics.render();
    assert.equal(rendered.match(/^taoswap_mcp_connections_total\{client="client-\d+"\} 1$/gm)?.length, MAX_CLIENT_NAMES);
    assert.match(rendered, /^taoswap_mcp_connections_total\{client="other"\} 6$/m);
    assert.match(rendered, /^taoswap_mcp_connections_total\{client="unnamed"\} 1$/m);
  });

  it("keeps the known clients and the operator's own under their label, from zero, whatever names came first", () => {
    const metrics = new Metrics("0", { clients: ["YuBot"] });
    metrics.tool("get_subnet");
    const started = metrics.render();
    for (const client of [...KNOWN_CLIENTS, "yubot", "other", "unnamed"]) {
      assert.ok(started.includes(`taoswap_mcp_connections_total{client="${client}"} 0\n`), client);
      assert.ok(started.includes(`taoswap_mcp_client_tool_calls_total{client="${client}",tool="get_subnet"} 0\n`), client);
    }
    for (let n = 0; n < MAX_CLIENT_NAMES + 3; n++) metrics.connection(`probe ${n}`);
    metrics.connection("yubot");
    metrics.connection("Claude-AI");
    const rendered = metrics.render();
    assert.match(rendered, /^taoswap_mcp_connections_total\{client="yubot"\} 1$/m);
    assert.match(rendered, /^taoswap_mcp_connections_total\{client="claude-ai"\} 1$/m);
    assert.match(rendered, /^taoswap_mcp_connections_total\{client="other"\} 3$/m);
  });

  it("counts a name that adds a suffix to a known one under the known name, the longest when two fit", () => {
    const metrics = new Metrics("0", { clients: ["yubot", "yubot-staging"] });
    for (const name of [
      "Anthropic",
      "Anthropic/ClaudeAI",
      "anthropic.toolbox",
      "yubot_2",
      "yubot-staging/eu",
      "claude-codex",
      "anthropics",
    ])
      metrics.connection(name);
    const lines = metrics.render().split("\n");
    for (const line of [
      'taoswap_mcp_connections_total{client="anthropic"} 3',
      'taoswap_mcp_connections_total{client="yubot"} 1',
      'taoswap_mcp_connections_total{client="yubot-staging"} 1',
      'taoswap_mcp_connections_total{client="claude-code"} 0',
      'taoswap_mcp_connections_total{client="claude-codex"} 1',
      'taoswap_mcp_connections_total{client="anthropics"} 1',
    ])
      assert.ok(lines.includes(line), `${line} in\n${lines.join("\n")}`);
  });

  it("counts a tool call for the client its request names, else for the one its address last named", () => {
    const metrics = new Metrics("0", { clients: ["yubot"] });
    metrics.tool("get_subnet");
    metrics.asked("get_subnet", undefined, "203.0.113.1");
    metrics.connection("yubot", "203.0.113.1");
    metrics.asked("get_subnet", undefined, "203.0.113.1");
    metrics.asked("get_subnet", undefined, "203.0.113.2");
    metrics.connection("Claude Code", "203.0.113.1");
    metrics.asked("get_subnet", undefined, "203.0.113.1");
    metrics.asked("get_subnet", "codex-mcp-client", "203.0.113.1");
    metrics.asked("no_such_tool", "yubot", "203.0.113.1");
    metrics.asked({ name: "get_subnet" }, 7, "203.0.113.9");
    const lines = metrics.render().split("\n");
    for (const line of [
      'taoswap_mcp_client_tool_calls_total{client="unnamed",tool="get_subnet"} 2',
      'taoswap_mcp_client_tool_calls_total{client="yubot",tool="get_subnet"} 1',
      'taoswap_mcp_client_tool_calls_total{client="claude-code",tool="get_subnet"} 1',
      'taoswap_mcp_client_tool_calls_total{client="codex-mcp-client",tool="get_subnet"} 1',
      'taoswap_mcp_client_tool_calls_total{client="yubot",tool="other"} 1',
      'taoswap_mcp_client_tool_calls_total{client="unnamed",tool="other"} 1',
    ])
      assert.ok(lines.includes(line), `${line} in\n${lines.join("\n")}`);
  });

  it("keeps the name of an address that still calls tools, and falls back on it when a call's own name is unusable", () => {
    const metrics = new Metrics("0");
    metrics.tool("get_subnet");
    metrics.connection("claude-code", "busy");
    for (let n = 0; n < MAX_REMEMBERED_ADDRESSES - 1; n++) metrics.connection("probe", `address ${n}`);
    metrics.asked("get_subnet", undefined, "busy");
    metrics.connection("probe", "one more");
    metrics.asked("get_subnet", undefined, "busy");
    metrics.asked("get_subnet", "???", "busy");
    metrics.asked("get_subnet", "", "nowhere");
    const rendered = metrics.render();
    assert.match(rendered, /^taoswap_mcp_client_tool_calls_total\{client="claude-code",tool="get_subnet"\} 3$/m);
    assert.match(rendered, /^taoswap_mcp_client_tool_calls_total\{client="unnamed",tool="get_subnet"\} 1$/m);
  });

  it("remembers the last name of a bounded number of addresses, and reads a bounded part of a name", () => {
    const metrics = new Metrics("0");
    metrics.tool("get_subnet");
    for (let n = 0; n <= MAX_REMEMBERED_ADDRESSES; n++) metrics.connection("claude-code", `address ${n}`);
    metrics.asked("get_subnet", undefined, "address 0");
    metrics.asked("get_subnet", undefined, "address 1");
    const rendered = metrics.render();
    assert.match(rendered, /^taoswap_mcp_client_tool_calls_total\{client="unnamed",tool="get_subnet"\} 1$/m);
    assert.match(rendered, /^taoswap_mcp_client_tool_calls_total\{client="claude-code",tool="get_subnet"\} 1$/m);
    assert.equal(clientLabel(`${"-".repeat(60_000)}a`), "");
    assert.equal(clientLabel(`${"a".repeat(39)} b`), "a".repeat(39));
    assert.equal(clientLabel(` Visual Studio Code ${"x".repeat(300)}`).length, 40);
    assert.equal(clientLabel(42), "");
  });

  it("shows a browser that opens / or /mcp how to add the server, and keeps 405 for a client that asks for a stream", async () => {
    const http = await serve({ allowedHosts: ["mcp.example.org", "127.0.0.1"] });
    const page = (path: string, host: string, accept = "text/html,application/xhtml+xml") =>
      send(http.port, { path, headers: { accept, host } });
    for (const path of ["/", "/mcp"]) {
      const reply = await page(path, "mcp.example.org");
      assert.equal(reply.status, 200, path);
      assert.match(String(reply.headers["content-type"]), /^text\/html/);
      assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/);
      assert.match(reply.text, /claude mcp add --transport http taoswap https:\/\/mcp\.example\.org\/mcp/);
      assert.match(reply.text, /href="https:\/\/docs\.taoswap\.org\/developers\/mcp\/"/);
    }
    assert.match((await page("/mcp", `127.0.0.1:${http.port}`)).text, new RegExp(`http://127\\.0\\.0\\.1:${http.port}/mcp`));
    for (const host of ["evil.example", "mcp.example.org<script>"]) {
      const reply = await page("/mcp", host);
      assert.doesNotMatch(reply.text, /evil|<script>/i, host);
      assert.match(reply.text, /https:\/\/&lt;this host&gt;\/mcp/, host);
    }
    assert.equal((await page("/mcp", "mcp.example.org", "text/event-stream")).status, 405);
    assert.equal((await page("/mcp", "mcp.example.org", "application/json")).status, 405);
    assert.equal((await page("/other", "mcp.example.org")).status, 404);
    await http.close();
  });

  it("serves GET /healthz, answers 405 to anything but POST on /mcp and 404 elsewhere", async () => {
    const http = await serve();
    const health = await send(http.port, { path: "/healthz" });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.text), { status: "ok" });
    const get = await send(http.port, { path: "/mcp", headers: { accept: "text/event-stream" } });
    assert.equal(get.status, 405);
    assert.equal(get.headers.allow, "POST");
    assert.equal((await send(http.port, { path: "/" })).status, 404);
    await http.close();
  });

  it("answers 504 to a request that outlasts its timeout", async () => {
    const http = await serve({ timeoutMs: 100 });
    http.hold();
    const late = await post(http.port, subnetCall(7, 64), modern("tools/call", "get_subnet"));
    assert.equal(late.status, 504);
    assert.deepEqual(JSON.parse(late.text), {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Gateway Timeout: no answer within 0.1 seconds" },
      id: 7,
    });
    http.release();
    await http.close();
  });

  it("ends a stream already open at the timeout with the error as its last event", async () => {
    const http = await serve({ timeoutMs: 100 });
    http.hold();
    const late = await post(http.port, legacyCall(7, 64), LEGACY);
    assert.equal(late.status, 200);
    assert.match(String(late.headers["content-type"]), /^text\/event-stream/);
    assert.deepEqual(message(late), {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Gateway Timeout: no answer within 0.1 seconds" },
      id: 7,
    });
    http.release();
    await http.close();
  });

  it("counts an answer cut at the timeout as 504, and a request whose client left as 499", async () => {
    const metrics = new Metrics("0");
    const http = await serve({ metrics, timeoutMs: 150 });
    http.hold();
    await post(http.port, legacyCall(1, 64), LEGACY);
    assert.equal((await post(http.port, subnetCall(2, 65), modern("tools/call", "get_subnet"))).status, 504);
    const leaving = httpRequest({
      host: "127.0.0.1",
      port: http.port,
      method: "POST",
      path: "/mcp",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...LEGACY },
      agent: false,
    });
    leaving.on("error", () => undefined);
    leaving.end(JSON.stringify(legacyCall(3, 66)));
    await until(() => http.calls.length === 3);
    leaving.destroy();
    await until(() => metrics.render().includes('status="499"'));
    http.release();
    const asked = 'taoswap_mcp_client_tool_calls_total{client="unnamed",tool="get_subnet"} 3';
    await until(() => metrics.render().includes(asked));
    const lines = metrics.render().split("\n");
    for (const line of [
      'taoswap_mcp_requests_total{method="tools/call",status="504"} 2',
      'taoswap_mcp_requests_total{method="tools/call",status="499"} 1',
      asked,
    ])
      assert.ok(lines.includes(line), `${line} in\n${lines.filter((l) => l.startsWith("taoswap_mcp_requests_total")).join("\n")}`);
    await http.close();
  });

  it("builds the shared client on the upstream, which paces the API in its stead", async () => {
    const agents: string[] = [];
    const upstream = new Upstream({
      requestsPerSecond: 1000,
      fetch: async (request) => {
        agents.push(request.headers.get("user-agent") ?? "");
        return json({});
      },
    });
    const client = upstreamClient(upstream);
    await Promise.all([1, 2, 3].map((netuid) => client.request(`/v2/subnets/${netuid}/`)));
    await client.request("/v2/subnets/1/");
    assert.equal(agents.length, 3);
    assert.match(agents[0] ?? "", /^taoswap-mcp\/\d+\.\d+\.\d+ taoswap\//);
  });

  it("goes on serving what it keeps while the API makes the shared client wait", async () => {
    const limited = () => new Response("{}", { status: 429, headers: { "retry-after": "60" } });
    const client = upstreamClient(new Upstream({ fetch: async ({ url }) => (url.includes("/64/") ? json({ kept: true }) : limited()) }));
    await client.request("/v2/subnets/64/");
    await assert.rejects(client.request("/v2/subnets/1/"), /RATE_LIMITED \(429\) .*: the API asked this server to wait 60 seconds$/);
    assert.deepEqual((await client.request("/v2/subnets/64/")).data, { kept: true });
  });
});

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function launch(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

describe("taoswap-mcp --http", () => {
  it("serves on the port asked, 0 for any free one, answers /healthz and stops on SIGTERM", async () => {
    const server = launch(["--http", "--port", "0"]);
    await until(() => /\/mcp, health at \/healthz\n/.test(server.stderr()));
    const port = Number(/http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(server.stderr())?.[1]);
    assert.equal((await send(port, { path: "/healthz" })).status, 200);
    server.child.kill("SIGTERM");
    assert.equal(await server.exited, 0);
    assert.equal(server.stdout(), "");
  });

  it("stops with a message on a setting it cannot use", async () => {
    const cases: [string[], Record<string, string>, RegExp][] = [
      [["--http", "--port", "70000"], {}, /--port must be a whole number from 0 to 65535: got 70000/],
      [["--http"], { TAOSWAP_MCP_PORT: "http" }, /TAOSWAP_MCP_PORT must be a whole number from 0 to 65535: got http/],
      [["--http", "--host", "bad host"], {}, /--host must be an IP address or a host name: got bad host/],
      [["--http"], { TAOSWAP_MCP_TRUST_PROXY: "yes" }, /TAOSWAP_MCP_TRUST_PROXY must be a whole number from 0 to 10: got yes/],
      [["--http"], { TAOSWAP_MCP_RATE_PER_IP: "0" }, /TAOSWAP_MCP_RATE_PER_IP must be a whole number from 1 to 1000000: got 0/],
      [["--http"], { TAOSWAP_MCP_MAX_QUEUE: "500" }, /TAOSWAP_MCP_MAX_QUEUE must be a whole number from 0 to 60: got 500/],
      [
        ["--http"],
        { TAOSWAP_MCP_ALLOWED_HOSTS: "mcp.example.org:443" },
        /TAOSWAP_MCP_ALLOWED_HOSTS must list host names.*got mcp\.example\.org:443/,
      ],
      [["--port", "8080"], {}, /--port and --host serve HTTP: add --http/],
      [
        ["--http"],
        { TAOSWAP_MCP_METRICS_CLIENTS: "yubot, !!" },
        /TAOSWAP_MCP_METRICS_CLIENTS must list at most 32 client names, comma-separated: got !!/,
      ],
    ];
    for (const [args, env, expected] of cases) {
      const run = launch(args, env);
      assert.equal(await run.exited, 2, args.join(" "));
      assert.match(run.stderr(), expected);
    }
  });

  it("counts the clients TAOSWAP_MCP_METRICS_CLIENTS names from zero", async () => {
    const server = launch(["--http", "--port", "0"], { TAOSWAP_MCP_METRICS: "1", TAOSWAP_MCP_METRICS_CLIENTS: "YuBot, my bot" });
    await until(() => /metrics at \/metrics\n/.test(server.stderr()));
    const port = Number(/http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(server.stderr())?.[1]);
    const lines = (await send(port, { path: "/metrics" })).text.split("\n");
    for (const client of ["yubot", "my-bot", "claude-ai"])
      assert.ok(lines.includes(`taoswap_mcp_connections_total{client="${client}"} 0`), client);
    server.child.kill("SIGTERM");
    assert.equal(await server.exited, 0);
  });
});
