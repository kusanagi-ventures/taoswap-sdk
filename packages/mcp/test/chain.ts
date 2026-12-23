/** What the chain makes of a prepared call: subtensor's own checks at runtime 602 (`pallets/subtensor/src/staking`), in rao, on pools of even weights. */
import type { UnsignedCall } from "../src/call.ts";

const RAO = 1_000_000_000n;
/** `DefaultMinStake`. */
const MIN_STAKE = 2_000_000n;

/** The rao received, or the name of the pallet's error. */
export type Outcome = bigint | "AmountTooLow" | "NotEnoughStakeToWithdraw" | "SlippageTooHigh";

/** A call by any name of the pallet, those the server no longer builds included. */
type Call = Pick<UnsignedCall, "args"> & { method: string };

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
export function onChain(call: Call, held: bigint): Outcome {
  if (call.args.netuid === 0 && call.method.startsWith("remove_stake")) return unstakeFromRoot(call, held);
  throw new Error(`${call.method} is not modelled`);
}
