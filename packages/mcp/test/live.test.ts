import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { launch } from "./launch.ts";

// Six requests against the live API through the built server, only with TAOSWAP_LIVE=1: never run this in a loop.
const live = process.env.TAOSWAP_LIVE === "1";

type CallResult = { content: { text: string }[]; isError?: boolean };

describe("live API over stdio", { skip: !live && "set TAOSWAP_LIVE=1 to call https://api.taoswap.org" }, () => {
  it("answers six tools from the live API, each stating its URL", async () => {
    const server = launch();
    await server.open();
    const call = async (name: string, args: object) => {
      const reply = await server.request("tools/call", { name, arguments: args });
      const result = reply.result as unknown as CallResult;
      const text = result.content.map((part) => part.text).join("\n");
      assert.notEqual(result.isError, true, `${name}: ${text}`);
      return text;
    };

    assert.match(await call("get_network_stats", {}), /^GET https:\/\/api\.taoswap\.org\/network-stats\/\n\n\{"date":"\d{4}-/);

    const subnet = await call("get_subnet", { netuid: 64 });
    assert.match(subnet, /^GET https:\/\/api\.taoswap\.org\/v2\/subnets\/64\/\?omit=neurons%2Cconviction%2Chyperparameters\n/);
    assert.equal(JSON.parse(subnet.split("\n\n")[1] ?? "").id, 64);

    const top = await call("list_subnets", { sort_by: "market_cap", max_items: 3 });
    assert.equal(JSON.parse(top.split("\n\n")[1] ?? "").results.length, 3);

    const history = await call("call_api", { path: "/v2/subnets/64/history/", params: { days: 7 } });
    assert.match(history, /^GET https:\/\/api\.taoswap\.org\/v2\/subnets\/64\/history\/\?days=7\n/);

    const found = JSON.parse(await call("search", { query: "64" })) as { results: { id: string; url: string }[] };
    assert.ok(found.results.some((result) => result.id === "subnet:64" && result.url === "https://taoswap.org/subnets/64"));
    const document = JSON.parse(await call("fetch", { id: "subnet:64" })) as { title: string; text: string };
    assert.match(document.title, /^Subnet 64/);
    assert.equal(JSON.parse(document.text.split("\n\n")[1] ?? "").id, 64);

    assert.equal(await server.close(), 0);
  });
});
