import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { estimateLimit, estimateTrade, type Pool, priceMovePercent } from "../src/estimate.ts";

/** The cases every Taoswap client runs, the same bytes in each. */
const shared = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as T;

interface ChainPool {
  netuid: number;
  tao_in_pool: number;
  alpha_in_pool: number;
  fee_rate_u16: number;
  spot_price: number;
}

describe("what the chain itself answered to a trade", () => {
  const { chain } = shared<{
    chain: {
      tokens: Record<string, ChainPool>;
      trades: { sell: string; buy: string; amount_rao: number; output_rao: number; limit_rao: number }[];
    };
  }>("swap_logic_vectors");
  const pools = new Map<number, Pool>(
    Object.values(chain.tokens).map((pool) => [pool.netuid, { price: pool.spot_price, tao: pool.tao_in_pool, alpha: pool.alpha_in_pool }]),
  );

  it("is estimated from the pools as the API serves them, as is the tightest limit it fills at", () => {
    assert.ok(chain.trades.length >= 124);
    for (const trade of chain.trades) {
      const [from, to] = [chain.tokens[trade.sell], chain.tokens[trade.buy]];
      const payer = from ?? to;
      assert.ok(payer);
      const asked = [from?.netuid ?? "tao", to?.netuid ?? "tao", trade.amount_rao / 1e9, pools, payer.fee_rate_u16] as const;
      const where = `${trade.amount_rao} rao of ${trade.sell} for ${trade.buy}`;
      // The API serves a price in whole rao, which its pools' weights are read back from.
      const slack = [from, to].reduce((sum, pool) => sum + (pool ? 2 / (pool.spot_price * 1e9) : 0), 1e-9);
      const near = (got: number, told: number, what: string) =>
        assert.ok(Math.abs(got - told) <= Math.max(2, told * slack), `the ${what} of ${where}: ${got} for ${told}`);
      near((estimateTrade(...asked)?.receive ?? Number.NaN) * 1e9, trade.output_rao, "output");
      const spot = (from?.spot_price ?? 1) / (from && to ? to.spot_price : 1);
      const move = (priceMovePercent(...asked) ?? Number.NaN) / 100;
      near((from ? spot * (1 - move) : (to?.spot_price ?? 1) * (1 + move)) * 1e9, trade.limit_rao, "limit");
    }
  });
});

it("names a limit order the type the page signs, at the edge of the market too", () => {
  const { order_type } = shared<{
    order_type: { name: string; side: "buy" | "sell"; market: number; limit: number; expected: string }[];
  }>("signed_terms_vectors");
  assert.ok(order_type.length > 5);
  for (const { name, side, market, limit, expected } of order_type)
    assert.equal(estimateLimit(side, limit, market, 1).orderType, expected, name);
});
