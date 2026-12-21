import { readFileSync } from "node:fs";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { Taoswap } from "taoswap";
import type { Manifest, OpenApiDocument } from "../src/catalog.ts";
import type { GlossaryEntry } from "../src/explain.ts";
import type { Metrics } from "../src/metrics.ts";
import { CLIENT_OPTIONS, createServer } from "../src/server.ts";

export const schema = JSON.parse(readFileSync(new URL("../../../openapi/taoswap-api.json", import.meta.url), "utf8")) as OpenApiDocument;
export const manifest = JSON.parse(readFileSync(new URL("../../../openapi/manifest.json", import.meta.url), "utf8")) as Manifest;

export const glossary = JSON.parse(readFileSync(new URL("../data/glossary.json", import.meta.url), "utf8")) as GlossaryEntry[];

export interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: { properties?: object };
  outputSchema?: { properties?: Record<string, unknown> };
  annotations?: Record<string, unknown>;
}

export interface ListedPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface PromptReply {
  result?: { messages: { role: string; content: { type: string; text: string } }[] };
  error?: { code: number; message: string };
}

type Message = { id?: number; result?: unknown; error?: unknown };

/** Speaks raw JSON-RPC to a server over an in-memory pair, as a 2025-11-25 client would. */
export async function connect(server: McpServer) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (message: Message) => void>();
  client.onmessage = (message) => {
    const reply = message as Message;
    if (typeof reply.id === "number") pending.get(reply.id)?.(reply);
  };
  await server.connect(transport);
  await client.start();
  let id = 0;
  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<Message>((resolve) => {
      const n = ++id;
      pending.set(n, resolve);
      void client.send({ jsonrpc: "2.0", id: n, method, params });
    });
  const init = await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return {
    init: init.result as { instructions?: string; serverInfo: { name: string; version: string } },
    listTools: async () => ((await request("tools/list", {})).result as { tools: ListedTool[] }).tools,
    call: async (name: string, args: Record<string, unknown>) => {
      const reply = await request("tools/call", { name, arguments: args });
      if (reply.error) throw new Error(JSON.stringify(reply.error));
      return reply.result as ToolResult;
    },
    listPrompts: async () => ((await request("prompts/list", {})).result as { prompts: ListedPrompt[] }).prompts,
    getPrompt: async (name: string, args: Record<string, string>) =>
      (await request("prompts/get", { name, arguments: args })) as PromptReply,
    request,
    close: () => client.close(),
  };
}

export async function mockServer(
  handler: (request: Request) => Response | Promise<Response>,
  maxChars?: number,
  schemaCopy: OpenApiDocument = schema,
  metrics?: Metrics,
) {
  const requests: Request[] = [];
  const client = new Taoswap({
    requestsPerSecond: 1000,
    maxRetries: 0,
    maxRetryWaitSeconds: CLIENT_OPTIONS.maxRetryWaitSeconds,
    fetch: async (request) => {
      requests.push(request);
      return handler(request);
    },
  });
  const session = await connect(
    createServer({ client, schema: schemaCopy, manifest, glossary, ...(maxChars ? { maxChars } : {}), ...(metrics ? { metrics } : {}) }),
  );
  return { ...session, requests };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function example(path: string): unknown {
  type Operation = { responses: Record<string, { content?: Record<string, { examples?: Record<string, { value: unknown }> }> }> };
  const content = (schema.paths[path]?.get as Operation | undefined)?.responses["200"]?.content?.["application/json"];
  return Object.values(content?.examples ?? {})[0]?.value ?? {};
}

export const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");
