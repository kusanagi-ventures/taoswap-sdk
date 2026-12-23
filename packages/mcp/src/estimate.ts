/** Indicative trade figures from the API's price and pool reserves, by taoswap-web's swap math: a weighted pool, the fee taken off the input. */

/** One subnet's pool as the API reads it: price in TAO per alpha, reserves in TAO and in alpha. */
export interface Pool {
  price: number;
  tao: number;
  alpha: number;
}

/** The chain's default swap fee, 33/65535, since the API serves no subnet's own rate. */
export const DEFAULT_FEE_RATE = 33 / 65535;

/** The chain's least stake, `DefaultMinStake`, in TAO. */
export const MIN_STAKE_TAO = 0.002;

export interface TradeEstimate {
  /** In the bought asset. */
  receive: number;
  /** What a trade of no size would receive at the current price, without fee or curve. */
  spot: number;
  /** The share of `spot` that the fee and the curve take, in percent. */
  priceImpactPercent: number;
  feePercent: number;
}

export type LimitOrderType = "LimitBuy" | "TakeProfit" | "StopLoss";

/** How far from the market, as a share of it, taoswap.org's limit page still counts a limit as at the market. */
const AT_MARKET = 0.0005;

export interface LimitEstimate {
  orderType: LimitOrderType;
  distancePercent: number;
  /** Whether the price already meets the limit, so that the order can fill as soon as it is signed. */
  triggersNow: boolean;
  /** At the limit price, before the pool's fee and price impact; undefined for a whole position. */
  receiveAtLimit: number | undefined;
}

/** w_base / w_quote, read back from price = (w_base / w_quote) x tao / alpha. */
const weightRatio = (pool: Pool) => (pool.price * pool.alpha) / pool.tao;

const alphaOut = (pool: Pool, tao: number) => pool.alpha * (1 - (pool.tao / (pool.tao + tao)) ** (1 / weightRatio(pool)));

const taoOut = (pool: Pool, alpha: number) => pool.tao * (1 - (pool.alpha / (pool.alpha + alpha)) ** weightRatio(pool));

/**
 * What selling `amount` of `sell` for `buy` receives: free TAO and root both count as TAO, one for one, and a swap between two
 * subnets pays the fee once, on the subnet sold. Undefined when a subnet traded has no pool in `pools`.
 */
export function estimateTrade(
  sell: "tao" | number,
  buy: "tao" | number,
  amount: number,
  pools: ReadonlyMap<number, Pool>,
): TradeEstimate | undefined {
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const from = sell === "tao" || sell === 0 ? null : pools.get(sell);
  const to = buy === "tao" || buy === 0 ? null : pools.get(buy);
  if (from === undefined || to === undefined) return undefined;
  if (from === null && to === null) return { receive: amount, spot: amount, priceImpactPercent: 0, feePercent: 0 };
  const net = amount * (1 - DEFAULT_FEE_RATE);
  let receive: number;
  let spot: number;
  if (from === null && to !== null) {
    receive = alphaOut(to, net);
    spot = amount / to.price;
  } else if (from !== null && to === null) {
    receive = taoOut(from, net);
    spot = amount * from.price;
  } else if (from !== null && to !== null) {
    receive = alphaOut(to, taoOut(from, net));
    spot = (amount * from.price) / to.price;
  } else return undefined;
  return { receive, spot, priceImpactPercent: ((spot - receive) / spot) * 100, feePercent: DEFAULT_FEE_RATE * 100 };
}

/**
 * The TAO a trade moves once the pool's fee is off, which the chain holds against its least stake: what a stake pays in, what an unstake
 * brings, or what passes between the two halves of a swap. Undefined when the subnet sold has no pool in `pools`.
 */
export function taoMoved(sell: "tao" | number, buy: "tao" | number, amount: number, pools: ReadonlyMap<number, Pool>): number | undefined {
  const net = amount * (1 - DEFAULT_FEE_RATE);
  if (sell === "tao") return buy === 0 ? amount : net;
  if (sell === 0) return amount;
  const from = pools.get(sell);
  return from && taoOut(from, net);
}

/**
 * How far the trade itself moves what a price-limited call holds its limit against, in percent: the pool's price once a stake or an
 * unstake has gone through, or the average rate a swap fills at, which the chain works out on the raw reserves and before the fee.
 * Undefined for a one-for-one trade or a missing pool.
 */
export function priceMovePercent(
  sell: "tao" | number,
  buy: "tao" | number,
  amount: number,
  pools: ReadonlyMap<number, Pool>,
): number | undefined {
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const from = sell === "tao" || sell === 0 ? undefined : pools.get(sell);
  const to = buy === "tao" || buy === 0 ? undefined : pools.get(buy);
  const net = amount * (1 - DEFAULT_FEE_RATE);
  if (sell === "tao" && to) {
    const left = to.alpha - alphaOut(to, net);
    return left > 0 ? ((weightRatio(to) * (to.tao + net)) / left / to.price - 1) * 100 : undefined;
  }
  if (buy === "tao" && from) return (1 - (weightRatio(from) * (from.tao - taoOut(from, net))) / (from.alpha + net) / from.price) * 100;
  if (from && to) {
    const rate = (to.alpha * from.tao) / (to.tao * from.alpha + amount * (from.tao + to.tao));
    return (1 - rate / (from.price / to.price)) * 100;
  }
  return undefined;
}

/** Whether a buy's limit sits above the market: the limit page signs none there, since the order would fill as a market buy. */
export const buysAboveMarket = (limitPrice: number, currentPrice: number): boolean => limitPrice > currentPrice * (1 + AT_MARKET);

/** A limit order's type and distance from the market, by the limit page's own rule, on prices scaled by 1e9. */
export function estimateLimit(side: "buy" | "sell", limitPrice: number, currentPrice: number, amount: number | undefined): LimitEstimate {
  const limit = Math.round(limitPrice * 1e9);
  const current = Math.round(currentPrice * 1e9);
  const orderType: LimitOrderType = side === "buy" ? "LimitBuy" : limit >= current * (1 - AT_MARKET) ? "TakeProfit" : "StopLoss";
  return {
    orderType,
    distancePercent: ((limitPrice - currentPrice) / currentPrice) * 100,
    // A buy triggers at or below its limit, a take-profit at or above it, a stop-loss at or below it.
    triggersNow: orderType === "LimitBuy" ? current <= limit : orderType === "TakeProfit" ? current >= limit : current <= limit,
    receiveAtLimit:
      amount === undefined || !Number.isFinite(amount) ? undefined : side === "buy" ? amount / limitPrice : amount * limitPrice,
  };
}
