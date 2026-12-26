/** A trade from the request to its outcome: the policy's checks, the one pinned call, the signature, the journal. */
import {
  type Chain,
  lastBlock,
  NETWORKS,
  type Outcome,
  type Position,
  RpcError,
  refusalText,
  type Simulation,
  UnknownBlock,
} from "./chain.ts";
import { signTransaction } from "./extrinsic.ts";
import { decodeAddress } from "./hash.ts";
import { confirmCall, encodeCall, RuntimeMismatch, type TradeCall, throughStakingProxy } from "./pins.ts";
import { fromHex, toHex } from "./scale.ts";
import {
  appendJournal,
  type JournalEntry,
  loadPolicy,
  openWallet,
  type Policy,
  policyFile,
  Refused,
  readJournal,
  spentLastDay,
  walletAddress,
} from "./store.ts";

const RAO = 1_000_000_000n;

export interface TradeRequest {
  /** `"tao"` for free TAO, or the netuid whose alpha is sold; 0 is root. */
  sell: "tao" | number;
  buy: "tao" | number;
  /** In the sold asset, 9 decimals at most; `"all"` sells a whole position. */
  amount: string;
  hotkey?: string | undefined;
  tolerancePercent?: number | undefined;
  /** Checks and prices the trade, and signs nothing. */
  dryRun?: boolean | undefined;
  /** Aborted when the client cancels: a trade not signed by then is not signed. */
  signal?: AbortSignal | undefined;
}

export interface TradeDeps {
  chain: Chain;
  home: string;
  password: string | undefined;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long a submitted trade is followed before the answer says it is still settling. */
  watchMs?: number;
}

export interface TradeResult {
  status: "dry_run" | "included" | "failed" | "refused" | "submitted";
  network: string;
  /** The wallet that signs. */
  signer: string;
  /** The coldkey traded for: the wallet itself, or the account it holds a Staking proxy of. */
  account: string;
  trade: {
    kind: "stake" | "unstake" | "swap";
    sell: "tao" | number;
    buy: "tao" | number;
    amount: string;
    amount_unit: string;
    hotkey: string;
  };
  call: { pallet: string; method: string; args: Record<string, string | number | boolean>; through_staking_proxy: boolean };
  /** `price_after` is where the trade's own size takes the price, by the runtime's swap simulation. */
  limit?: { price: string; unit: string; tolerance_percent: number; reference_price: string; price_after: string };
  expected?: { receive: string; unit: string };
  /** What the caps count the trade as, in TAO. */
  tao_value: string;
  caps: { max_tao_per_trade: number; max_tao_per_day: number; spent_tao_24h: string; policy_file: string };
  hash?: string;
  block?: number;
  url?: string;
  moved?: { event: string; netuid: number; tao: string; alpha: string }[];
  error?: string;
  note: string;
}

/** Rao as a decimal of whole units, without trailing zeros. */
export function fromRao(rao: bigint): string {
  const whole = rao / RAO;
  const fraction = (rao % RAO).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function toRao(amount: string): bigint {
  const match = /^(\d{1,12})(?:\.(\d{1,9}))?$/.exec(amount);
  if (!match)
    throw new Refused(`amount must be a positive decimal with at most 9 decimals, such as "1.5", or "all": got ${JSON.stringify(amount)}`);
  const rao = BigInt(match[1] ?? "0") * RAO + BigInt((match[2] ?? "").padEnd(9, "0"));
  if (rao <= 0n) throw new Refused("amount must be above 0");
  return rao;
}

const unitOf = (side: "tao" | number) => (side === "tao" ? "TAO" : side === 0 ? "TAO staked on root" : `alpha of subnet ${side}`);

function netuidOf(side: "tao" | number, name: string): "tao" | number {
  if (side === "tao" || (Number.isInteger(side) && side >= 0 && side <= 65535)) return side;
  throw new Refused(`${name} must be "tao" or a netuid from 0 to 65535`);
}

interface Plan {
  kind: "stake" | "unstake" | "swap";
  hotkey: string;
  amount: bigint;
  call: TradeCall;
  limit: { price: bigint; reference: bigint; unit: string; after: bigint } | undefined;
  expected: { receive: bigint; unit: string };
  taoValue: bigint;
  /** Free TAO the account must hold, on a stake. */
  spends?: bigint;
}

function describe(call: TradeCall, hotkey: string): { method: string; args: Record<string, string | number | boolean> } {
  switch (call.method) {
    case "add_stake":
      return { method: call.method, args: { hotkey, netuid: call.netuid, amount_staked: call.amount.toString() } };
    case "remove_stake":
      return { method: call.method, args: { hotkey, netuid: call.netuid, amount_unstaked: call.amount.toString() } };
    case "add_stake_limit":
      return {
        method: call.method,
        args: {
          hotkey,
          netuid: call.netuid,
          amount_staked: call.amount.toString(),
          limit_price: call.limit.toString(),
          allow_partial: false,
        },
      };
    case "remove_stake_limit":
      return {
        method: call.method,
        args: {
          hotkey,
          netuid: call.netuid,
          amount_unstaked: call.amount.toString(),
          limit_price: call.limit.toString(),
          allow_partial: false,
        },
      };
    case "remove_stake_full_limit":
      return { method: call.method, args: { hotkey, netuid: call.netuid, limit_price: call.limit.toString() } };
    case "swap_stake_limit":
      return {
        method: call.method,
        args: {
          hotkey,
          origin_netuid: call.origin,
          destination_netuid: call.destination,
          alpha_amount: call.amount.toString(),
          limit_price: call.limit.toString(),
          allow_partial: false,
        },
      };
  }
}

/** A step past a trade's size, worth at least 0.001 TAO so that integer amounts still measure a slope. */
const stepPast = (amount: bigint, raoPerUnit: bigint) => {
  const least = (1_000_000n * RAO) / raoPerUnit + 1n;
  const step = amount / 1000n;
  if (step > least) return step;
  return least;
};

const UNMEASURED =
  "The node could not simulate this trade, so where its size takes the price is unknown: nothing was signed. Try again in a moment.";

/**
 * The runtime's simulation of a trade, or a refusal: a trade whose own price impact cannot be measured is not signed. The runtime
 * answers zeros for a swap its pool cannot make.
 */
async function measure(simulate: () => Promise<Simulation>): Promise<Simulation> {
  let simulated: Simulation;
  try {
    simulated = await simulate();
  } catch (caught) {
    if (caught instanceof RuntimeMismatch || caught instanceof UnknownBlock) throw caught;
    throw new Refused(UNMEASURED);
  }
  if (simulated.tao <= 0n || simulated.alpha <= 0n) throw new Refused(UNMEASURED);
  return simulated;
}

/** The pool's price just past a trade, times 1e9: TAO per alpha between the simulated trade and one a step larger. */
function slope(first: Simulation, second: Simulation): bigint {
  const [tao, alpha] = [second.tao - first.tao, second.alpha - first.alpha];
  const price = tao > 0n && alpha > 0n ? (tao * RAO) / alpha : 0n;
  if (price <= 0n) throw new Refused(UNMEASURED);
  return price;
}

/**
 * Where a stake of `amount` takes the pool's price, by the runtime's own swap. The chain fails a trade whose price ends past
 * its limit and keeps the fee, so the signer measures it first.
 */
async function priceAfterStake(chain: Chain, at: string, netuid: number, amount: bigint, simulated: Simulation): Promise<bigint> {
  return slope(simulated, await measure(() => chain.simulateStake(netuid, amount + stepPast(amount, RAO), at)));
}

async function priceAfterUnstake(
  chain: Chain,
  at: string,
  netuid: number,
  amount: bigint,
  price: bigint,
  simulated: Simulation,
): Promise<bigint> {
  return slope(simulated, await measure(() => chain.simulateUnstake(netuid, amount + stepPast(amount, price), at)));
}

/** How far `to` sits from `from`, in percent with three decimals. */
function percentApart(from: bigint, to: bigint): string {
  const gap = to > from ? to - from : from - to;
  return (Number((gap * 100_000n) / from) / 1000).toString();
}

/** The hotkeys of the positions a refusal names, ten at most: the node can report any number. */
const hotkeysOf = (held: Position[]) =>
  `${held
    .slice(0, 10)
    .map((position) => position.hotkey)
    .join(", ")}${held.length > 10 ? ` and ${held.length - 10} more` : ""}`;

/** The position sold: the one the request names, or the only one the account holds on the subnet. */
function positionSold(positions: Position[], netuid: number, hotkey: string | undefined, account: string): Position {
  const held = positions.filter((position) => position.netuid === netuid);
  if (held.length === 0) throw new Refused(`${account} holds no position on subnet ${netuid}.`);
  if (hotkey !== undefined) {
    const named = held.find((position) => position.hotkey === hotkey);
    if (!named) throw new Refused(`${account} holds no position with ${hotkey} on subnet ${netuid}: it holds ${hotkeysOf(held)}.`);
    return named;
  }
  const [only] = held;
  if (held.length > 1 || !only)
    throw new Refused(
      `${account} holds ${held.length} positions on subnet ${netuid}: name the hotkey of the one to sell, among ${hotkeysOf(held)}.`,
    );
  return only;
}

/**
 * A trade and its figures, all read at the block `at`: the two simulations differ by a thousandth, so a market move between them
 * would pass for the trade's.
 */
async function plan(
  chain: Chain,
  policy: Policy,
  request: TradeRequest,
  account: string,
  tolerancePercent: number,
  at: string,
): Promise<Plan> {
  const sell = netuidOf(request.sell, "sell");
  const buy = netuidOf(request.buy, "buy");
  if (sell === buy) throw new Refused("sell and buy are the same: a trade needs two different assets");
  for (const side of [sell, buy])
    if (side !== "tao" && policy.netuids !== null && !policy.netuids.includes(side))
      throw new Refused(`The policy does not allow subnet ${side}: its netuids are ${policy.netuids.join(", ") || "none"}.`);
  const bps = toleranceBps(tolerancePercent);
  const whole = request.amount === "all";
  const priced = async (netuid: number) => {
    const price = await chain.price(netuid, at);
    if (price <= 0n) throw new Refused(`Subnet ${netuid} has no pool price, so no limit can bound the trade.`);
    return price;
  };
  // A limit is a whole number of rao, rounded toward the price so that it is never wider than the tolerance: at a price of a
  // few rao that leaves no room, and 0 would read as no limit at all.
  const noRoom = () =>
    new Refused(
      "At a price this small, a limit in whole rao leaves no room for this tolerance: nothing is signed. Raise tolerance_percent.",
    );
  const ceiling = (price: bigint) => {
    const limit = (price * (10_000n + bps)) / 10_000n;
    if (limit <= price) throw noRoom();
    return limit;
  };
  const floor = (price: bigint) => {
    const limit = (price * (10_000n - bps) + 9_999n) / 10_000n;
    if (limit <= 0n || limit >= price) throw noRoom();
    return limit;
  };
  // The chain fails a smaller trade in its block and keeps the fee, which no cap counts.
  const minimum = await chain.minimumTrade();
  const largeEnough = (kind: string, tao: bigint, least = minimum, orElse = "") => {
    if (tao < least)
      throw new Refused(
        `The chain takes no ${kind} worth under ${fromRao(minimum)} TAO, the pool's fee taken off, and keeps the transaction fee of one it fails: nothing was signed. Raise the amount${orElse}.`,
      );
  };
  const largeEnoughPart = (tao: bigint) => largeEnough("unstake of part of a position", tao, minimum, ', or sell it whole with "all"');
  // What the caps count a sale as: its TAO at the pool's price, or what it simulates to where that is more.
  const worth = (amount: bigint, price: bigint, simulated: Simulation) => {
    const atPrice = (amount * price) / RAO;
    if (simulated.tao > atPrice) return simulated.tao;
    return atPrice;
  };

  if (sell === "tao") {
    if (buy === "tao") throw new Refused("a trade needs two different assets");
    if (whole) throw new Refused('amount "all" sells a whole position: a stake names its amount of TAO');
    const hotkey = request.hotkey ?? policy.validators[0];
    if (hotkey === undefined) throw new Refused("The policy lists no validator to stake to.");
    if (!policy.validators.includes(hotkey))
      throw new Refused(`The policy does not allow staking to ${hotkey}: its validators are ${policy.validators.join(", ")}.`);
    const amount = toRao(request.amount);
    if (buy === 0) {
      largeEnough("stake", amount);
      return {
        kind: "stake",
        hotkey,
        amount,
        call: { method: "add_stake", hotkey: decodeAddress(hotkey), netuid: 0, amount },
        limit: undefined,
        expected: { receive: amount, unit: unitOf(0) },
        taoValue: amount,
        spends: amount,
      };
    }
    const price = await priced(buy);
    const limit = ceiling(price);
    const simulated = await measure(() => chain.simulateStake(buy, amount, at));
    largeEnough("stake", simulated.tao);
    const after = await priceAfterStake(chain, at, buy, amount, simulated);
    return {
      kind: "stake",
      hotkey,
      amount,
      call: { method: "add_stake_limit", hotkey: decodeAddress(hotkey), netuid: buy, amount, limit },
      limit: { price: limit, reference: price, unit: "TAO per alpha", after },
      expected: { receive: simulated.alpha, unit: unitOf(buy) },
      taoValue: amount,
      spends: amount,
    };
  }

  const position = positionSold(await chain.positions(account, at), sell, request.hotkey, account);
  const amount = whole ? position.stake : toRao(request.amount);
  if (amount > position.stake)
    throw new Refused(
      `The position with ${position.hotkey} on subnet ${sell} holds ${fromRao(position.stake)}, less than the ${fromRao(amount)} to sell.`,
    );
  const hotkey = decodeAddress(position.hotkey);

  if (buy === "tao") {
    if (sell === 0) {
      if (amount < position.stake) largeEnoughPart(amount);
      return {
        kind: "unstake",
        hotkey: position.hotkey,
        amount,
        call: { method: "remove_stake", hotkey, netuid: 0, amount },
        limit: undefined,
        expected: { receive: amount, unit: "TAO" },
        taoValue: amount,
      };
    }
    const price = await priced(sell);
    const limit = floor(price);
    const simulated = await measure(() => chain.simulateUnstake(sell, amount, at));
    // A named amount leaves behind what the position earns until its block, however close to the whole it is.
    if (!whole) largeEnoughPart(simulated.tao);
    const after = await priceAfterUnstake(chain, at, sell, amount, price, simulated);
    return {
      kind: "unstake",
      hotkey: position.hotkey,
      amount,
      call: whole
        ? { method: "remove_stake_full_limit", hotkey, netuid: sell, limit }
        : { method: "remove_stake_limit", hotkey, netuid: sell, amount, limit },
      limit: { price: limit, reference: price, unit: "TAO per alpha", after },
      expected: { receive: simulated.tao, unit: "TAO" },
      taoValue: worth(amount, price, simulated),
    };
  }

  if (sell === 0 || buy === 0)
    throw new Refused(
      "This signer makes a swap with root on one side as two trades by choice, though the chain takes a price limit there: unstake to free TAO, then stake. That costs a second transaction fee, leaves the amount in free TAO in between and counts it twice against max_tao_per_day.",
    );
  const [from, to] = [await priced(sell), await priced(buy)];
  const ratio = (from * RAO) / to;
  const limit = floor(ratio);
  const sold = await measure(() => chain.simulateUnstake(sell, amount, at));
  largeEnough("swap", sold.tao, minimum + 1n);
  // A swap pays the fee of the pool it leaves alone, where a simulated stake pays one too: simulated on what leaves `sold.tao`
  // once that fee is off, the stake buys what the swap receives.
  const charged = await measure(() => chain.simulateStake(buy, sold.tao, at));
  const paid = (sold.tao * sold.tao + charged.tao - 1n) / charged.tao;
  const bought = await measure(() => chain.simulateStake(buy, paid, at));
  const fromAfter = await priceAfterUnstake(chain, at, sell, amount, from, sold);
  const toAfter = await priceAfterStake(chain, at, buy, paid, bought);
  const after = (fromAfter * RAO) / toAfter;
  return {
    kind: "swap",
    hotkey: position.hotkey,
    amount,
    call: { method: "swap_stake_limit", hotkey, origin: sell, destination: buy, amount, limit },
    limit: { price: limit, reference: ratio, unit: `alpha of subnet ${buy} per alpha of subnet ${sell}`, after },
    expected: { receive: bought.alpha, unit: unitOf(buy) },
    taoValue: worth(amount, from, sold),
  };
}

/** Reads a plan at the newest block, and again at a newer one when a node behind the others does not hold it yet. */
async function atBest(chain: Chain, sleep: (ms: number) => Promise<void>, read: (at: string) => Promise<Plan>): Promise<Plan> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read(await chain.bestHash());
    } catch (caught) {
      if (!(caught instanceof UnknownBlock) || attempt === 3) throw caught;
      await sleep(2000);
    }
  }
}

/** `entry` with what became of it in a block, without what the node first said of it. */
function journalUpdate({ error: _, ...entry }: JournalEntry, outcome: Outcome): JournalEntry {
  const placed = { ...entry, block: outcome.block, index: outcome.index };
  if (!outcome.success) return { ...placed, status: "failed", error: outcome.error };
  return {
    ...placed,
    status: "included",
    moved: outcome.events.map((event) => ({
      name: event.name,
      netuid: event.netuid,
      tao: event.tao.toString(),
      alpha: event.alpha.toString(),
    })),
  };
}

/**
 * A trade is signed at a block already final. When the chain has still not reached that block an hour later, the node had given a
 * false one, and no lifetime would ever end the trade: it stops holding the wallet up.
 */
const GIVE_UP_MS = 3_600_000;

/**
 * Settles the journal's trades that were sent and not yet seen in a block: found, with their outcome, or expired once the chain
 * finalized past the last block they could land in. Returns the trades still settling.
 */
export async function settlePending(deps: Pick<TradeDeps, "chain" | "home" | "now">): Promise<JournalEntry[]> {
  const { chain, home } = deps;
  const now = deps.now ?? (() => new Date());
  const pending = readJournal(home, chain.network).filter((entry) => entry.status === "submitted");
  if (pending.length === 0) return [];
  // Both heads are read before the blocks are searched: a trade is given up only when every block it could land in was final
  // by then, and so was searched.
  const final = (await chain.finalizedHead()).number;
  const best = Math.max(await chain.bestNumber(), final);
  const still: JournalEntry[] = [];
  for (const entry of pending) {
    const last = lastBlock(entry.birth);
    const place = await chain.find(fromHex(entry.transaction), entry.birth + 1, Math.min(best, last));
    if (place) {
      let outcome: Outcome | undefined;
      try {
        outcome = await chain.outcome(place);
      } catch (caught) {
        // No answer may come the next time. A block whose state the node dropped, or events a newer runtime reads otherwise, will
        // not: the trade is kept as counted, since a wallet that can never settle it would sign nothing again.
        if (caught instanceof RpcError && caught.code === undefined) throw caught;
      }
      appendJournal(
        home,
        chain.network,
        outcome
          ? journalUpdate(entry, outcome)
          : {
              ...entry,
              status: "included",
              block: place.block,
              index: place.index,
              error: "in a block whose events this node no longer serves: counted as traded, its outcome unread",
            },
      );
    } else if (final > last)
      appendJournal(home, chain.network, { ...entry, status: "expired", error: "never included: its lifetime ended" });
    else if (final < entry.birth && now().getTime() - Date.parse(entry.time) > GIVE_UP_MS)
      appendJournal(home, chain.network, {
        ...entry,
        status: "expired",
        error: "signed at a block that the chain had not reached an hour later: its outcome is unknown",
      });
    else still.push(entry);
  }
  return still;
}

/** The tolerance in whole hundredths of a percent, rounded down: never wider than asked. */
export const toleranceBps = (percent: number) => BigInt(Math.floor(percent * 100 + 1e-9));

/**
 * The codes with which a node's pool turns a transaction away, or its server the request (-32601). Already imported (1013) and
 * temporarily banned (1012) are not among them, nor is a code a gateway can answer once it has passed the transaction on.
 */
const TURNED_AWAY: ReadonlySet<number> = new Set([-32601, 1001, 1002, 1010, 1011, 1014, 1015, 1016, 1018, 1019, 1020, 1021]);

const queues = new Map<string, Promise<unknown>>();

/** How long after its request a trade may be signed: later, the client may have given the call up and asked again. */
const SIGN_WITHIN_MS = 60_000;

/** Runs one trade at a time per wallet folder, so two never share a nonce or slip past the caps together. */
export function executeTrade(deps: TradeDeps, request: TradeRequest): Promise<TradeResult> {
  const now = deps.now ?? (() => new Date());
  const asked = now().getTime();
  const late = () => now().getTime() - asked > SIGN_WITHIN_MS;
  const previous = queues.get(deps.home) ?? Promise.resolve();
  const next = previous.then(
    () => run(deps, request, late),
    () => run(deps, request, late),
  );
  queues.set(
    deps.home,
    next.catch(() => undefined),
  );
  return next;
}

/** Left in the wallet by a stake of its own TAO, for the transaction fee: twice what a trade pays. */
const FEE_ROOM = 2_000_000n;

/** A cap of the policy, in rao. */
const capOf = (tao: number) => BigInt(Math.round(tao * 1e9));

async function run(deps: TradeDeps, request: TradeRequest, late: () => boolean): Promise<TradeResult> {
  const { chain, home } = deps;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const network = chain.network;
  if (walletAddress(home) === undefined) throw new Refused("No wallet yet: call create_wallet first.");
  const policy = loadPolicy(home, network);
  // What a trade counts for comes from the node and can round to nothing: a cap under a rao is the user's stop, whatever it counts.
  for (const name of ["max_tao_per_trade", "max_tao_per_day"] as const)
    if (policy[name] < 1e-9)
      throw new Refused(
        `The policy's ${name} is ${policy[name]}, so no trade is signed. Only the user raises it, in ${policyFile(home, network)}.`,
      );
  const tolerance = request.tolerancePercent ?? policy.max_tolerance_percent;
  if (!(tolerance >= 0.01) || tolerance > policy.max_tolerance_percent)
    throw new Refused(`tolerance_percent must be from 0.01 to ${policy.max_tolerance_percent}, the policy's max_tolerance_percent.`);
  const signer = openWallet(home, deps.password);
  const account = policy.acts_for ?? signer.address;
  const viaProxy = account !== signer.address;

  const runtime = await chain.runtime();
  // Earlier trades are settled first, so that the prices and positions read next are the ones this trade meets.
  if (!request.dryRun && (await settlePending(deps)).length > 0)
    throw new Refused("An earlier trade of this wallet is still settling: call get_wallet in a minute, then try again.");
  if (viaProxy) {
    const grants = await chain.proxies(account);
    if (!grants.some((grant) => grant.delegate === signer.address && grant.type === "Staking" && grant.delay === 0))
      throw new Refused(
        `${account} has not granted this wallet a Staking proxy. Its owner grants one with Proxy.add_proxy(${signer.address}, Staking, 0), such as btcli proxy add --delegate ${signer.address} --proxy-type Staking --delay 0.`,
      );
  }
  const planned = await atBest(chain, sleep, (at) => plan(chain, policy, request, account, tolerance, at));

  const entries = readJournal(home, network);
  const spent = spentLastDay(entries, now());
  const caps = {
    max_tao_per_trade: policy.max_tao_per_trade,
    max_tao_per_day: policy.max_tao_per_day,
    spent_tao_24h: fromRao(spent),
    policy_file: policyFile(home, network),
  };
  if (planned.taoValue > capOf(policy.max_tao_per_trade))
    throw new Refused(
      `This trade is worth ${fromRao(planned.taoValue)} TAO, above the policy's max_tao_per_trade of ${policy.max_tao_per_trade}. Only the user raises it, in ${caps.policy_file}.`,
    );
  if (spent + planned.taoValue > capOf(policy.max_tao_per_day))
    throw new Refused(
      `This trade is worth ${fromRao(planned.taoValue)} TAO and the last 24 hours already hold ${fromRao(spent)}, above the policy's max_tao_per_day of ${policy.max_tao_per_day}. Only the user raises it, in ${caps.policy_file}.`,
    );

  if (planned.spends !== undefined) {
    const free = await chain.free(account);
    if (free < planned.spends)
      throw new Refused(`${account} holds ${fromRao(free)} free TAO, less than the ${fromRao(planned.spends)} to stake.`);
    if (!viaProxy && free < planned.spends + FEE_ROOM)
      throw new Refused(
        `${account} holds ${fromRao(free)} free TAO and pays the transaction fee from it: leave ${fromRao(FEE_ROOM)} of it for the fee.`,
      );
  }

  // A stake's limit is a ceiling, a sale's a floor: either way the price must not end on the far side of it.
  const { limit } = planned;
  if (limit && (planned.kind === "stake" ? limit.after > limit.price : limit.after < limit.price))
    throw new Refused(
      `At this size the trade itself moves the price by about ${percentApart(limit.reference, limit.after)}%, past its ${tolerance}% tolerance: the chain would fail it and keep the fee, so nothing was signed. Lower the amount, or raise tolerance_percent, which the policy allows up to ${policy.max_tolerance_percent}.`,
    );

  const real = viaProxy ? decodeAddress(account) : undefined;
  const inner = encodeCall(planned.call);
  const call = real ? throughStakingProxy(real, inner) : inner;
  confirmCall(runtime.metadata, call, planned.call, real);

  const described = describe(planned.call, planned.hotkey);
  const result: TradeResult = {
    status: "dry_run",
    network: NETWORKS[network].name,
    signer: signer.address,
    account,
    trade: {
      kind: planned.kind,
      sell: request.sell,
      buy: request.buy,
      amount: fromRao(planned.amount),
      amount_unit: unitOf(request.sell),
      hotkey: planned.hotkey,
    },
    call: { pallet: "SubtensorModule", ...described, through_staking_proxy: viaProxy },
    ...(planned.limit
      ? {
          limit: {
            price: fromRao(planned.limit.price),
            unit: planned.limit.unit,
            tolerance_percent: Number(toleranceBps(tolerance)) / 100,
            reference_price: fromRao(planned.limit.reference),
            price_after: fromRao(planned.limit.after),
          },
        }
      : {}),
    expected: { receive: fromRao(planned.expected.receive), unit: planned.expected.unit },
    tao_value: fromRao(planned.taoValue),
    caps,
    note: "Nothing was signed: a dry run checks the policy and prices the trade.",
  };
  if (request.dryRun) return result;

  // A stake of the wallet's own TAO has just shown that it holds some.
  if ((viaProxy || planned.spends === undefined) && (await chain.free(signer.address)) === 0n)
    throw new Refused(`The wallet ${signer.address} holds no TAO to pay the transaction fee: the user funds it first.`);

  const birth = await chain.finalizedHead();
  const nonce = await chain.nonce(signer.address);
  // The user stops a trade by its policy file or by cancelling it, and either can come while the node answers. Nothing waits
  // between here and the signature.
  if (request.signal?.aborted) throw new Refused("The request was cancelled before the signature: nothing was signed.");
  if (late())
    throw new Refused(
      "The checks ended over a minute after this trade was asked, too late to sign it: nothing was signed. Ask for it again.",
    );
  if (JSON.stringify(loadPolicy(home, network)) !== JSON.stringify(policy))
    throw new Refused("The policy file changed while this trade was being checked: nothing was signed. Ask for the trade again.");
  const signed = signTransaction(call, signer, {
    specVersion: runtime.specVersion,
    transactionVersion: runtime.transactionVersion,
    genesisHash: fromHex(NETWORKS[network].genesisHash),
    birth: { number: birth.number, hash: fromHex(birth.hash) },
    nonce,
  });
  const entry: JournalEntry = {
    time: now().toISOString(),
    hash: signed.hash,
    status: "submitted",
    kind: planned.kind,
    sell: request.sell,
    buy: request.buy,
    amount: planned.amount.toString(),
    tao_value: planned.taoValue.toString(),
    account,
    method: described.method,
    birth: birth.number,
    transaction: toHex(signed.bytes),
  };
  // Written before sending, so a trade whose answer is lost still counts against the caps until it is settled.
  appendJournal(home, network, entry);
  result.hash = signed.hash;
  // The queue above orders the trades of one process. Another process on the same folder may have signed since the checks:
  // of two, whichever wrote its line second reads the other's here, and does not send.
  const others = readJournal(home, network).filter((other) => other.hash !== entry.hash);
  if (
    others.some((other) => other.status === "submitted") ||
    spentLastDay(others, now()) + planned.taoValue > capOf(policy.max_tao_per_day)
  ) {
    appendJournal(home, network, {
      ...entry,
      status: "refused",
      tao_value: "0",
      error: "not sent: another taoswap-signer process traded with this wallet",
    });
    throw new Refused("Another taoswap-signer process is trading with this wallet: nothing was sent. Try again in a minute.");
  }
  // Once the transaction is sent, the answer says what became of it even when the journal cannot be written: the line above
  // keeps the trade counted.
  const record = (update: JournalEntry): string => {
    try {
      appendJournal(home, network, update);
      return "";
    } catch {
      return " The journal could not be written: it still holds this trade as sent, and get_wallet settles it.";
    }
  };

  let unconfirmed: string | undefined;
  try {
    await chain.submit(signed.bytes);
  } catch (caught) {
    if (caught instanceof RpcError && caught.code !== undefined && TURNED_AWAY.has(caught.code)) {
      chain.forgetRuntime();
      const error = refusalText(caught);
      const unwritten = record({ ...entry, status: "refused", error });
      return {
        ...result,
        status: "refused",
        error,
        note: `The node refused the transaction before any block: nothing moved, and no fee was paid. Only the node says so, so the trade still counts in the day's cap.${unwritten}`,
      };
    }
    // No answer is not a refusal: the transaction may have reached the node, so it is followed like any other.
    unconfirmed = caught instanceof Error ? caught.message : String(caught);
    record({ ...entry, error: unconfirmed });
  }

  const until = Date.now() + (deps.watchMs ?? 45_000);
  const searchedBlocks = new Set<string>();
  let next = birth.number + 1;
  while (Date.now() < until) {
    const best = await chain.bestNumber().catch(() => undefined);
    // A read that failed leaves `next` where it was, so no block is passed over unread.
    const searched =
      best === undefined
        ? undefined
        : await chain.find(signed.bytes, next, Math.min(best, lastBlock(birth.number)), searchedBlocks).then(
            (place) => ({ place }),
            () => undefined,
          );
    const place = searched?.place;
    // A block that holds the transaction and cannot be read yet is read again: the journal keeps the trade as sent until then.
    const outcome = place && (await chain.outcome(place).catch(() => undefined));
    if (outcome) {
      const unwritten = record(journalUpdate(entry, outcome));
      const explorer = NETWORKS[network].explorer;
      const placed = { ...result, block: outcome.block, ...(explorer ? { url: `${explorer}${outcome.block}-${outcome.index}` } : {}) };
      if (!outcome.success)
        return {
          ...placed,
          status: "failed",
          error: outcome.error,
          note: `The transaction entered a block and its call failed: nothing was traded, the fee was paid, and the trade still counts in the day's cap.${unwritten}`,
        };
      return {
        ...placed,
        status: "included",
        moved: outcome.events.map((event) => ({
          event: event.name,
          netuid: event.netuid,
          tao: fromRao(event.tao),
          alpha: fromRao(event.alpha),
        })),
        note: `Included in block ${outcome.block}, not yet final.${unwritten}`,
      };
    }
    // The newest blocks can still be replaced, so they are read again.
    if (searched && best !== undefined && !place) next = Math.max(next, best - 1);
    await sleep(4000);
  }
  return {
    ...result,
    status: "submitted",
    ...(unconfirmed === undefined ? {} : { error: unconfirmed }),
    note: `${unconfirmed === undefined ? "Sent, and not" : "The node did not confirm that it took the transaction, which is not"} seen in a block yet: it can land until block ${lastBlock(birth.number)}. get_wallet settles it and shows the outcome; do not send the trade again before.`,
  };
}
