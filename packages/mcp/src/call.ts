/** The unsigned chain call of a trade, for a wallet on the user's machine to sign: this server signs nothing and holds no key. */

/** Taoswap's validator (Kusanagi), which taoswap.org stakes to when the user names none. */
export const HOUSE_HOTKEY = "5CszMVts9ueMUSKdAwLFSLT7u4oyxN7fUBpo8Z3ETw1ggMUV";
export const DEFAULT_TOLERANCE_PERCENT = 1;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
/** One TAO for one, times 1e9: the rate of root, and the highest limit it takes. */
const ROOT_PRICE = "1000000000";

export type CallMethod = "add_stake" | "add_stake_limit" | "remove_stake_limit" | "swap_stake_limit";

/** A SubtensorModule call by the names its runtime metadata gives it: u64 amounts in rao as decimal text, prices in rao per alpha. */
export interface UnsignedCall {
  pallet: "SubtensorModule";
  method: CallMethod;
  args: Record<string, string | number | boolean>;
}

export interface TradeCallInput {
  sell: "tao" | number;
  buy: "tao" | number;
  /** The link's amount: a positive decimal with at most 6 decimals, in the sold asset. */
  amount: string;
  /** The validator staked to, or the one whose position is sold; undefined when the user named none. */
  hotkey: string | undefined;
  tolerancePercent: number;
  /** TAO per alpha of each subnet traded, where the API serves one. */
  prices: ReadonlyMap<number, number>;
}

export type TradeCall =
  | {
      call: UnsignedCall;
      /** What limit_price bounds, in TAO per alpha, or alpha received per alpha sold on a swap; undefined on root, which has no price. */
      referencePrice: number | undefined;
      /** Whether the call stakes with HOUSE_HOTKEY because the user named no validator. */
      houseHotkey: boolean;
    }
  | { call: undefined; reason: string };

/** The rao of a decimal's whole part and of the first 9 digits of its fraction. */
const raoOf = (whole: string, fraction: string): bigint => BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0").slice(0, 9));

/** A decimal with at most 9 decimals as rao. */
export function toRao(amount: string): bigint {
  const [whole = "0", fraction = ""] = amount.split(".");
  return raoOf(whole, fraction);
}

/** "5.7e-7" as "0.00000057", by string arithmetic. */
function expandExponential(value: string): string {
  const [mantissa = "", exponent = "0"] = value.toLowerCase().split("e");
  const [whole = "", fraction = ""] = mantissa.split(".");
  const digits = whole + fraction;
  const point = whole.length + Number.parseInt(exponent, 10);
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** A price as the u64 the chain reads, scaled by 1e9: floored, or rounded up for a ceiling. */
export function priceToRao(price: number, rounding: "floor" | "ceil"): bigint {
  if (!Number.isFinite(price) || price <= 0) return 0n;
  let text = String(price);
  if (/e/i.test(text)) text = expandExponential(text);
  const [whole = "0", fraction = ""] = text.split(".");
  const rao = raoOf(whole || "0", fraction);
  return rounding === "ceil" && /[1-9]/.test(fraction.slice(9)) ? rao + 1n : rao;
}

/**
 * The call a trade signs: a price-limited call that fails rather than fill past the limit, allow_partial off. The limit sits
 * `tolerancePercent` from the API's last price, so it bounds the trade's own price impact and the market's move together, where
 * taoswap.org puts its slippage on top of that impact, to bound the move alone. Root trades one for one: a stake there carries no limit,
 * and an unstake carries that rate, since remove_stake sells the whole position where it holds less than the amount.
 */
export function tradeCall(input: TradeCallInput): TradeCall {
  const { sell, buy, hotkey, prices } = input;
  const rao = toRao(input.amount);
  if (rao > U64_MAX) return { call: undefined, reason: "the amount is past what the chain's u64 holds" };
  const amount = rao.toString();
  const tolerance = input.tolerancePercent / 100;
  const noPrice = (netuid: number) => `the API serves no price for subnet ${netuid}, so no limit can be set`;
  // A limit is a whole number of rao: at a price of a few rao it sits further from the price than the tolerance asked for.
  const unheld = (limit: bigint, reference: number) =>
    limit <= 0n
      ? "the limit rounds to 0 rao, which the chain reads as no limit"
      : Math.abs(Number(limit) / 1e9 / reference - 1) > 2 * tolerance
        ? "the price is too small for a limit in whole rao to hold this tolerance"
        : undefined;

  if (sell === "tao" && typeof buy === "number") {
    const staked = { hotkey: hotkey ?? HOUSE_HOTKEY, netuid: buy, amount_staked: amount };
    const houseHotkey = hotkey === undefined;
    if (buy === 0)
      return { call: { pallet: "SubtensorModule", method: "add_stake", args: staked }, referencePrice: undefined, houseHotkey };
    const price = prices.get(buy);
    if (price === undefined) return { call: undefined, reason: noPrice(buy) };
    const limit = priceToRao(price * (1 + tolerance), "ceil");
    const reason = unheld(limit, price);
    if (reason) return { call: undefined, reason };
    return {
      call: {
        pallet: "SubtensorModule",
        method: "add_stake_limit",
        args: { ...staked, limit_price: limit.toString(), allow_partial: false },
      },
      referencePrice: price,
      houseHotkey,
    };
  }

  if (hotkey === undefined)
    return { call: undefined, reason: "name the hotkey of the position sold, which the link leaves to the app and a call cannot" };

  if (typeof sell === "number" && buy === "tao") {
    const unstaked = { hotkey, netuid: sell, amount_unstaked: amount };
    if (sell === 0)
      return {
        call: {
          pallet: "SubtensorModule",
          method: "remove_stake_limit",
          args: { ...unstaked, limit_price: ROOT_PRICE, allow_partial: false },
        },
        referencePrice: undefined,
        houseHotkey: false,
      };
    const price = prices.get(sell);
    if (price === undefined) return { call: undefined, reason: noPrice(sell) };
    const limit = priceToRao(price * (1 - tolerance), "floor");
    const reason = unheld(limit, price);
    if (reason) return { call: undefined, reason };
    return {
      call: {
        pallet: "SubtensorModule",
        method: "remove_stake_limit",
        args: { ...unstaked, limit_price: limit.toString(), allow_partial: false },
      },
      referencePrice: price,
      houseHotkey: false,
    };
  }

  if (typeof sell === "number" && typeof buy === "number") {
    if (sell === 0 || buy === 0)
      return {
        call: undefined,
        reason:
          "this server builds none for a swap with root on one side, by choice, though the chain takes a price limit there: the link makes it as one swap, while unstaking to free TAO, then staking, costs a second transaction fee and leaves the amount in free TAO in between",
      };
    const from = prices.get(sell);
    const to = prices.get(buy);
    if (from === undefined) return { call: undefined, reason: noPrice(sell) };
    if (to === undefined) return { call: undefined, reason: noPrice(buy) };
    const ratio = from / to;
    const limit = priceToRao(ratio * (1 - tolerance), "floor");
    const reason = unheld(limit, ratio);
    if (reason) return { call: undefined, reason };
    return {
      call: {
        pallet: "SubtensorModule",
        method: "swap_stake_limit",
        args: {
          hotkey,
          origin_netuid: sell,
          destination_netuid: buy,
          alpha_amount: amount,
          limit_price: limit.toString(),
          allow_partial: false,
        },
      },
      referencePrice: ratio,
      houseHotkey: false,
    };
  }

  return { call: undefined, reason: "a trade needs two different assets" };
}

/** The call as one line: SubtensorModule.add_stake_limit(hotkey=..., netuid=64, ...). */
export function callLine(call: UnsignedCall): string {
  return `${call.pallet}.${call.method}(${Object.entries(call.args)
    .map(([name, value]) => `${name}=${value}`)
    .join(", ")})`;
}
