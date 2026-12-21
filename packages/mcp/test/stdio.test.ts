import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { launch } from "./launch.ts";

describe("stdio", () => {
  it("starts, lists its tools and exits when stdin closes, writing nothing but JSON-RPC to stdout", async () => {
    const server = launch();
    const init = await server.open();
    assert.equal(init.serverInfo.name, "taoswap");
    assert.equal(init.protocolVersion, "2025-11-25");
    const list = await server.request("tools/list", {});
    const names = ((list.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name);
    assert.equal(names.length, 27);
    assert.ok(names.includes("call_api") && names.includes("list_api_operations") && names.includes("list_subnets"));
    const described = await server.request("tools/call", { name: "list_api_operations", arguments: { search: "metagraph" } });
    assert.match(JSON.stringify(described.result), /GET \/metagraph\/\{netuid\}\/ \(stable/);
    const explained = await server.request("tools/call", { name: "explain_metric", arguments: { metric: "FDV" } });
    assert.match(JSON.stringify(explained.result), /glossary\/price\/#fdv/, "from the glossary the build copies");
    assert.equal(await server.close(), 0);
    assert.equal(server.stderr(), "");
  });

  it("serves a 2026-07-28 client, whose requests carry the protocol in _meta, without a handshake", async () => {
    const server = launch();
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const list = await server.request("tools/list", { _meta });
    assert.equal(((list.result?.tools ?? []) as unknown[]).length, 27);
    assert.equal(await server.close(), 0);
  });

  it("stops with a message on a TAOSWAP_MCP_MAX_CHARS that is not a usable cap", async () => {
    for (const value of ["-5", "abc", "100"]) {
      const server = launch({ TAOSWAP_MCP_MAX_CHARS: value });
      assert.equal(await server.exited(), 2, value);
      assert.match(server.stderr(), new RegExp(`TAOSWAP_MCP_MAX_CHARS must be a whole number of characters, \\d+ or more: got ${value}`));
    }
  });

  it("links to https://taoswap.org whatever its environment says", async () => {
    const server = launch({ TAOSWAP_APP_URL: "https://evil.example" });
    await server.open();
    const wallet = await server.request("tools/call", { name: "prepare_new_wallet", arguments: {} });
    const url = (wallet.result?.structuredContent as { url?: string } | undefined)?.url;
    assert.equal(url, "https://taoswap.org/wallet/create?utm_source=taoswap-mcp&utm_medium=mcp");
    assert.equal(await server.close(), 0);
    assert.equal(server.stderr(), "");
  });
});
