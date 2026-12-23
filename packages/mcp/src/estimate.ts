/** Indicative trade figures from the API's price and pool reserves, by the chain's own swap: a weighted pool, the fee taken off the input. */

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

const RAO = 1e9;
const inRao = (amount: number): bigint => BigInt(Math.round(amount * RAO));
const fromRao = (rao: bigint): number => Number(rao) / RAO;

/** The default fee rate as the chain holds it, a fraction of 64 bits, which floors the fee. */
const FEE_BITS = (33n << 64n) / 65535n;
const afterFee = (rao: bigint): bigint => rao - ((rao * FEE_BITS) >> 64n);

/**
 * w_base / w_quote, read back from price = (w_base / w_quote) x tao / alpha. The API serves the price in whole rao: within one of them
 * of the reserves' own ratio, it cannot tell the weights from even ones.
 */
const weightRatio = ({ price, tao, alpha }: Pool): number => (Math.abs(price - tao / alpha) < 1 / RAO ? 1 : (price * alpha) / tao);

/** What a pool pays for `paid`, in whole rao, `exponent` being the weight of the asset paid in over the other's. */
function swapOut(paid: bigint, reserveIn: number, reserveOut: number, exponent: number): bigint {
  const [held, left] = [inRao(reserveIn), inRao(reserveOut)];
  if (exponent === 1) return (left * paid) / (held + paid);
  return BigInt(Math.floor(Number(left) * -Math.expm1(-exponent * Math.log1p(Number(paid) / Number(held)))));
}

const alphaOut = (pool: Pool, tao: bigint): bigint => swapOut(tao, pool.tao, pool.alpha, 1 / weightRatio(pool));
const taoOut = (pool: Pool, alpha: bigint): bigint => swapOut(alpha, pool.alpha, pool.tao, weightRatio(pool));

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
  const net = afterFee(inRao(amount));
  let bought: bigint;
  let spot: number;
  if (from === null && to !== null) {
    bought = alphaOut(to, net);
    spot = amount / to.price;
  } else if (from !== null && to === null) {
    bought = taoOut(from, net);
    spot = amount * from.price;
  } else if (from !== null && to !== null) {
    bought = alphaOut(to, taoOut(from, net));
    spot = (amount * from.price) / to.price;
  } else return undefined;
  const receive = fromRao(bought);
  return { receive, spot, priceImpactPercent: ((spot - receive) / spot) * 100, feePercent: DEFAULT_FEE_RATE * 100 };
}

/**
 * The TAO a trade moves once the pool's fee is off, which the chain holds against its least stake: what a stake pays in, what an unstake
 * brings, or what passes between the two halves of a swap. Undefined when the subnet sold has no pool in `pools`.
 */
export function taoMoved(sell: "tao" | number, buy: "tao" | number, amount: number, pools: ReadonlyMap<number, Pool>): number | undefined {
  if (!Number.isFinite(amount)) return undefined;
  if (sell === 0 || (sell === "tao" && buy === 0)) return amount;
  const net = afterFee(inRao(amount));
  if (sell === "tao") return fromRao(net);
  const from = pools.get(sell);
  return from && fromRao(taoOut(from, net));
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
  const paid = afterFee(inRao(amount));
  const net = fromRao(paid);
  if (sell === "tao" && to) {
    const left = to.alpha - fromRao(alphaOut(to, paid));
    return left > 0 ? ((weightRatio(to) * (to.tao + net)) / left / to.price - 1) * 100 : undefined;
  }
  if (buy === "tao" && from)
    return (1 - (weightRatio(from) * (from.tao - fromRao(taoOut(from, paid)))) / (from.alpha + net) / from.price) * 100;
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
  const limit = Math.round(limitPrice * RAO);
  const current = Math.round(currentPrice * RAO);
  const rao = amount === undefined || !Number.isFinite(amount) ? undefined : inRao(amount);
  const orderType: LimitOrderType = side === "buy" ? "LimitBuy" : limit >= current * (1 - AT_MARKET) ? "TakeProfit" : "StopLoss";
  return {
    orderType,
    distancePercent: ((limitPrice - currentPrice) / currentPrice) * 100,
    // A buy triggers at or below its limit, a take-profit at or above it, a stop-loss at or below it.
    triggersNow: orderType === "LimitBuy" ? current <= limit : orderType === "TakeProfit" ? current >= limit : current <= limit,
    receiveAtLimit:
      rao === undefined ? undefined : fromRao(side === "buy" ? (rao * BigInt(RAO)) / BigInt(limit) : (rao * BigInt(limit)) / BigInt(RAO)),
  };
}
