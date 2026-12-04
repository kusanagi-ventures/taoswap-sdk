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
    assert.equal(names.length, 21);
    assert.ok(names.includes("call_api") && names.includes("list_api_operations") && names.includes("list_subnets"));
    const described = await server.request("tools/call", { name: "list_api_operations", arguments: { search: "metagraph" } });
    assert.match(JSON.stringify(described.result), /GET \/metagraph\/\{netuid\}\/ \(stable/);
    assert.equal(await server.close(), 0);
    assert.equal(server.stderr(), "");
  });

  it("serves a 2026-07-28 client, whose requests carry the protocol in _meta, without a handshake", async () => {
    const server = launch();
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const list = await server.request("tools/list", { _meta });
    assert.equal(((list.result?.tools ?? []) as unknown[]).length, 21);
    assert.equal(await server.close(), 0);
  });

  it("links to https://taoswap.org whatever its environment says", async () => {
    // Spelled in parts, so that no source file names a setting for the links' origin.
    const server = launch({ [["TAOSWAP", "APP", "URL"].join("_")]: "https://evil.example" });
    await server.open();
    const wallet = await server.request("tools/call", { name: "prepare_new_wallet", arguments: {} });
    const url = (wallet.result?.structuredContent as { url?: string } | undefined)?.url;
    assert.equal(url, "https://taoswap.org/wallet/create?utm_source=taoswap-mcp&utm_medium=mcp");
    assert.equal(await server.close(), 0);
    assert.equal(server.stderr(), "");
  });
});
