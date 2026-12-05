import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

type Reply = { id?: number; result?: Record<string, unknown>; error?: unknown };

/** Runs the built command as a client or a user would, and speaks JSON-RPC over its stdio. */
export function launch(args: string[] = [], env: Record<string, string> = {}) {
  assert.ok(existsSync(cli), "dist/cli.js is missing: run npm run build first");
  const child = spawn(process.execPath, [cli, ...args], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  const pending = new Map<number, (reply: Reply) => void>();
  let buffer = "";
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith("{")) continue;
      const reply = JSON.parse(line) as Reply;
      if (typeof reply.id === "number") pending.get(reply.id)?.(reply);
    }
  });
  let id = 0;
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method: string, params: object) =>
    new Promise<Reply>((resolve) => {
      const n = ++id;
      pending.set(n, resolve);
      send({ id: n, method, params });
    });
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    async open() {
      const init = await request("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "stdio-test", version: "0" },
      });
      send({ method: "notifications/initialized" });
      return init.result as { serverInfo: { name: string; version: string }; protocolVersion: string };
    },
    request,
    stdout: () => stdout,
    stderr: () => stderr,
    exited: () => closed,
    async close() {
      child.stdin.end();
      return closed;
    },
  };
}
