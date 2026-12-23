/** What the chain makes of a prepared call: subtensor's own checks at runtime 602 (`pallets/subtensor/src/staking`), in rao, on pools of even weights. */
import type { UnsignedCall } from "../src/call.ts";

const RAO = 1_000_000_000n;
/** `DefaultMinStake`. */
const MIN_STAKE = 2_000_000n;
/** The default `FeeRate`, 33 over 65,535, as the pallet holds it: a fixed-point fraction of 64 bits. */
const FEE = (33n << 64n) / 65535n;

/** A subnet's reserves, in rao. */
export interface Reserves {
  tao: bigint;
  alpha: bigint;
}

/** The rao received, or the name of the pallet's error. */
export type Outcome = bigint | "AmountTooLow" | "NotEnoughStakeToWithdraw" | "SlippageTooHigh";

/** A call by any name of the pallet, those the server no longer builds included. */
type Call = Pick<UnsignedCall, "args"> & { method: string };

const net = (amount: bigint) => amount - ((amount * FEE) >> 64n);
/** `Balancer::swap_out` at even weights. */
const swapOut = (input: bigint, reserveIn: bigint, reserveOut: bigint) => (reserveOut * input) / (reserveIn + input);
/** The most a pool takes before its price reaches the limit, fee included: `get_max_amount_add` and `get_max_amount_remove`. */
const mostUntil = (reserveIn: bigint, ratio: number) => (ratio <= 1 ? 0 : (Number(reserveIn) * (Math.sqrt(ratio) - 1)) / (1 - 33 / 65535));
const priceOf = ({ tao, alpha }: Reserves) => Number(tao) / Number(alpha);

/** Root stake is one TAO for one: `remove_stake` caps the amount at the position first, `remove_stake_limit` does not. */
function unstakeFromRoot(call: Call, held: bigint): Outcome {
  const asked = BigInt(call.args.amount_unstaked as string);
  const amount = call.method === "remove_stake" && asked > held ? held : asked;
  if (amount > held) return "NotEnoughStakeToWithdraw";
  if (amount < held && amount < MIN_STAKE) return "AmountTooLow";
  // `get_max_amount_remove`: no limit above one TAO for one is ever met on root.
  if (call.method === "remove_stake_limit" && BigInt(call.args.limit_price as string) > RAO) return "SlippageTooHigh";
  return amount;
}

/** `held` is the position the signer has where the call takes stake from. */
export function onChain(call: Call, held = 0n, pools: Record<number, Reserves> = {}): Outcome {
  const { args, method } = call;
  const rao = (name: string) => BigInt(args[name] as string);
  const pool = (name: string) => pools[args[name] as number] as Reserves;
  if (args.netuid === 0 && method.startsWith("remove_stake")) return unstakeFromRoot(call, held);
  const limit = Number(rao("limit_price")) / 1e9;
  if (method === "add_stake_limit") {
    const [amount, { tao, alpha }] = [rao("amount_staked"), pool("netuid")];
    if (net(amount) < MIN_STAKE) return "AmountTooLow";
    if (Number(amount) > mostUntil(tao, limit / priceOf({ tao, alpha }))) return "SlippageTooHigh";
    return swapOut(net(amount), tao, alpha);
  }
  if (method === "remove_stake_limit") {
    const [amount, { tao, alpha }] = [rao("amount_unstaked"), pool("netuid")];
    if (amount > held) return "NotEnoughStakeToWithdraw";
    const received = swapOut(net(amount), alpha, tao);
    if (amount < held && received < MIN_STAKE) return "AmountTooLow";
    return Number(amount) > mostUntil(alpha, priceOf({ tao, alpha }) / limit) ? "SlippageTooHigh" : received;
  }
  if (method !== "swap_stake_limit") throw new Error(`${method} is not modelled`);
  const [amount, from, to] = [rao("alpha_amount"), pool("origin_netuid"), pool("destination_netuid")];
  if (amount > held) return "NotEnoughStakeToWithdraw";
  // The destination's fee is dropped, so that a swap pays one.
  const between = swapOut(net(amount), from.alpha, from.tao);
  if (between <= MIN_STAKE) return "AmountTooLow";
  // `get_max_amount_move`: the most alpha whose average rate stays at the limit, on the raw reserves and without a fee.
  const most =
    limit > priceOf(from) / priceOf(to)
      ? 0n
      : ((to.alpha * from.tao * RAO) / rao("limit_price") - from.alpha * to.tao) / (from.tao + to.tao);
  return amount > most ? "SlippageTooHigh" : swapOut(between, to.tao, to.alpha);
}
