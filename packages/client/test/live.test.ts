import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Taoswap } from "../src/index.ts";

// Four requests against the live API, only with TAOSWAP_LIVE=1: never run this in a loop.
const live = process.env.TAOSWAP_LIVE === "1";

describe("live API", { skip: !live && "set TAOSWAP_LIVE=1 to call https://api.taoswap.org" }, () => {
  const taoswap = new Taoswap({ userAgent: "taoswap-live-test" });

  it("reads the network snapshot", async () => {
    const stats = await taoswap.get("/network-stats/");
    assert.match(String(stats.date), /^\d{4}-\d{2}-\d{2}$/);
    assert.ok((stats.total_staked_tao ?? 0) > 0);
  });

  it("reads one subnet without its heavy blocks", async () => {
    const subnet = await taoswap.get("/v2/subnets/{netuid}/", {
      path: { netuid: 64 },
      query: { omit: "neurons,conviction,hyperparameters" },
    });
    assert.equal(subnet.id, 64);
    assert.ok(subnet.price > 0);
  });

  it("walks two pages of trades through the cursor", async () => {
    const trades = [];
    for await (const trade of taoswap.paginate("/trades/", { query: { netuid: 64, page_size: 5 } }, { maxPages: 2 })) {
      trades.push(trade);
    }
    assert.equal(trades.length, 10);
    assert.ok(trades.every((trade) => trade.netuid === 64));
    assert.ok((trades[5]?.block ?? 0) <= (trades[4]?.block ?? 0), "the second page is older");
  });
});
