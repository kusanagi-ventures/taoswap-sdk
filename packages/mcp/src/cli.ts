#!/usr/bin/env node
import { type AddressInfo, isIP } from "node:net";
import { parseArgs } from "node:util";
import { localhostAllowedHostnames } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createHttpServer, HTTP_DEFAULTS, MAX_BODY_BYTES } from "./http.ts";
import { clientLabel, KNOWN_CLIENTS, MAX_KNOWN_CLIENTS, Metrics } from "./metrics.ts";
import { createServer, defaultClient, MIN_MAX_CHARS, VERSION } from "./server.ts";
import { UPSTREAM_DEFAULTS, Upstream, upstreamClient } from "./upstream.ts";

/** At 4 requests a second, a request queued behind this many starts within the client's 20-second timeout. */
const MAX_QUEUE_LIMIT = 60;
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}
const help = `taoswap-mcp ${VERSION}: MCP server for the Taoswap Bittensor API (https://api.taoswap.org).

Usage:
  npx -y taoswap-mcp@latest          serves MCP over stdio, to the client that starts it
  npx -y taoswap-mcp@latest --http   serves MCP over Streamable HTTP at /mcp, without sessions, and GET /healthz
    --port <port>                    or TAOSWAP_MCP_PORT: ${HTTP_DEFAULTS.port} by default, 0 for any free port
    --host <address>                 or TAOSWAP_MCP_HOST: ${HTTP_DEFAULTS.host} by default

Environment:
  TAOSWAP_MCP_MAX_CHARS              caps the length of a tool answer (40000 by default, ${MIN_MAX_CHARS} at least)

With --http:
  TAOSWAP_MCP_TRUST_PROXY            reverse proxies in front, each appending to X-Forwarded-For (0: the header is ignored)
  TAOSWAP_MCP_ALLOWED_HOSTS          Host names accepted, comma-separated, or * (localhost names on a loopback host, else any)
  TAOSWAP_MCP_ALLOWED_ORIGINS        browser Origin names accepted, comma-separated (localhost names)
  TAOSWAP_MCP_RATE_PER_IP            requests a minute per client address (${HTTP_DEFAULTS.ratePerIp})
  TAOSWAP_MCP_CONCURRENT_PER_IP      requests at once per client address (${HTTP_DEFAULTS.concurrentPerIp})
  TAOSWAP_MCP_CONCURRENT             requests at once in all (${HTTP_DEFAULTS.concurrent})
  TAOSWAP_MCP_TIMEOUT                seconds a request may take, its answer included (${HTTP_DEFAULTS.timeoutSeconds})
  TAOSWAP_MCP_MAX_QUEUE              API requests that may wait their turn before a tool call fails as busy (${UPSTREAM_DEFAULTS.maxQueued}, ${MAX_QUEUE_LIMIT} at most)
  TAOSWAP_MCP_CACHE_MB               megabytes of API answers kept in memory (${UPSTREAM_DEFAULTS.maxBytes / 1024 / 1024})
  TAOSWAP_MCP_METRICS                1 serves Prometheus counters at GET /metrics, which a proxy should keep private (0)
  TAOSWAP_MCP_METRICS_CLIENTS        client names counted from zero under their own label, comma-separated, besides ${KNOWN_CLIENTS.join(", ")}
A request body is ${MAX_BODY_BYTES / 1024} KiB at most.`;

const flags = (() => {
  try {
    const options = { help: { type: "boolean" }, http: { type: "boolean" }, port: { type: "string" }, host: { type: "string" } } as const;
    return parseArgs({ args, options }).values;
  } catch {
    return undefined;
  }
})();
if (!flags || flags.help) {
  console.log(help);
  process.exit(flags ? 0 : 2);
}

const rawMaxChars = process.env.TAOSWAP_MCP_MAX_CHARS?.trim() ?? "";
const maxChars = rawMaxChars === "" ? undefined : Number(rawMaxChars);
if (maxChars !== undefined && (!Number.isInteger(maxChars) || maxChars < MIN_MAX_CHARS)) {
  console.error(`taoswap-mcp: TAOSWAP_MCP_MAX_CHARS must be a whole number of characters, ${MIN_MAX_CHARS} or more: got ${rawMaxChars}`);
  process.exit(2);
}

if (!flags.http) {
  if (flags.port !== undefined || flags.host !== undefined) fail("--port and --host serve HTTP: add --http");
  const client = defaultClient();
  serveStdio(() => createServer({ client, ...(maxChars ? { maxChars } : {}) }), {
    onerror: (error) => console.error(`taoswap-mcp: ${error.message}`),
  });
} else {
  serveHttp();
}

function serveHttp(): void {
  const env = process.env;
  const port = whole(...pick("--port", flags?.port, "TAOSWAP_MCP_PORT"), HTTP_DEFAULTS.port, 0, 65_535);
  const [hostName, rawHost] = pick("--host", flags?.host, "TAOSWAP_MCP_HOST");
  const host = rawHost?.trim() || HTTP_DEFAULTS.host;
  if (!isHostName(host) || host.startsWith("[")) fail(`${hostName} must be an IP address or a host name: got ${host}`);
  const loopback = host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
  const rawHosts = env.TAOSWAP_MCP_ALLOWED_HOSTS?.trim() ?? "";
  const allowedHosts =
    rawHosts === ""
      ? loopback
        ? localhostAllowedHostnames()
        : undefined
      : rawHosts === "*"
        ? undefined
        : hostList("TAOSWAP_MCP_ALLOWED_HOSTS", rawHosts);
  const rawOrigins = env.TAOSWAP_MCP_ALLOWED_ORIGINS?.trim() ?? "";
  const allowedOrigins = rawOrigins === "" ? undefined : hostList("TAOSWAP_MCP_ALLOWED_ORIGINS", rawOrigins);
  const trustProxy = whole("TAOSWAP_MCP_TRUST_PROXY", env.TAOSWAP_MCP_TRUST_PROXY, 0, 0, 10);
  const ratePerIp = whole("TAOSWAP_MCP_RATE_PER_IP", env.TAOSWAP_MCP_RATE_PER_IP, HTTP_DEFAULTS.ratePerIp, 1, 1_000_000);
  const concurrentPerIp = whole(
    "TAOSWAP_MCP_CONCURRENT_PER_IP",
    env.TAOSWAP_MCP_CONCURRENT_PER_IP,
    HTTP_DEFAULTS.concurrentPerIp,
    1,
    100_000,
  );
  const concurrent = whole("TAOSWAP_MCP_CONCURRENT", env.TAOSWAP_MCP_CONCURRENT, HTTP_DEFAULTS.concurrent, 1, 100_000);
  const timeout = whole("TAOSWAP_MCP_TIMEOUT", env.TAOSWAP_MCP_TIMEOUT, HTTP_DEFAULTS.timeoutSeconds, 1, 3600);
  const maxQueued = whole("TAOSWAP_MCP_MAX_QUEUE", env.TAOSWAP_MCP_MAX_QUEUE, UPSTREAM_DEFAULTS.maxQueued, 0, MAX_QUEUE_LIMIT);
  const cacheMb = whole("TAOSWAP_MCP_CACHE_MB", env.TAOSWAP_MCP_CACHE_MB, UPSTREAM_DEFAULTS.maxBytes / 1024 / 1024, 0, 65_536);
  const clients = clientList("TAOSWAP_MCP_METRICS_CLIENTS", env.TAOSWAP_MCP_METRICS_CLIENTS);
  const metrics = whole("TAOSWAP_MCP_METRICS", env.TAOSWAP_MCP_METRICS, 0, 0, 1) === 1 ? new Metrics(VERSION, { clients }) : undefined;

  const client = upstreamClient(new Upstream({ maxQueued, maxBytes: cacheMb * 1024 * 1024, ...(metrics ? { metrics } : {}) }));
  const server = createHttpServer({
    factory: () => createServer({ client, ...(maxChars ? { maxChars } : {}), ...(metrics ? { metrics } : {}) }),
    trustProxy,
    ...(allowedHosts ? { allowedHosts } : {}),
    ...(allowedOrigins ? { allowedOrigins } : {}),
    ratePerIp,
    concurrentPerIp,
    concurrent,
    timeoutMs: timeout * 1000,
    onerror: (error) => console.error(`taoswap-mcp: ${error.message}`),
    ...(metrics ? { metrics } : {}),
  });
  server.on("error", (error) => {
    console.error(`taoswap-mcp: cannot serve HTTP on ${host} port ${port}: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    const bound = server.address() as AddressInfo;
    const at = bound.family === "IPv6" ? `[${bound.address}]` : bound.address;
    console.error(
      `taoswap-mcp ${VERSION}: MCP over Streamable HTTP at http://${at}:${bound.port}/mcp, health at /healthz${metrics ? ", metrics at /metrics" : ""}`,
    );
  });
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

/** The flag when given, else the environment variable, with the name to report it under. */
function pick(flag: string, value: string | undefined, variable: string): [string, string | undefined] {
  return value !== undefined ? [flag, value] : [variable, process.env[variable]];
}

function whole(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = raw?.trim() ?? "";
  if (text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) fail(`${name} must be a whole number from ${min} to ${max}: got ${text}`);
  return value;
}

function isHostName(entry: string): boolean {
  return isIP(entry) !== 0 || (entry.startsWith("[") && entry.endsWith("]") && isIP(entry.slice(1, -1)) === 6) || HOST_NAME.test(entry);
}

/** Host names as the SDK compares them: lowercase, without scheme or port, IPv6 in brackets. */
function hostList(name: string, raw: string): string[] {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const wrong = entries.find((entry) => !isHostName(entry) || isIP(entry) === 6);
  if (entries.length === 0 || wrong !== undefined)
    fail(`${name} must list host names, comma-separated, without scheme or port and IPv6 in brackets: got ${wrong ?? raw}`);
  return entries;
}

function clientList(name: string, raw: string | undefined): string[] {
  const entries = (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const wrong = entries.find((entry) => clientLabel(entry) === "");
  if (wrong !== undefined || entries.length > MAX_KNOWN_CLIENTS)
    fail(`${name} must list at most ${MAX_KNOWN_CLIENTS} client names, comma-separated: got ${wrong ?? `${entries.length} names`}`);
  return entries;
}

function fail(message: string): never {
  console.error(`taoswap-mcp: ${message}`);
  process.exit(2);
}
