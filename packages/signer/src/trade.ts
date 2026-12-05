/** A trade from the request to its outcome: the policy's checks, the one pinned call, the signature, the journal. */
import { type Chain, lastBlock, NETWORKS, type Outcome, type Position, RpcError, refusalText, type Simulation } from "./chain.ts";
import { signTransaction } from "./extrinsic.ts";
import { decodeAddress } from "./hash.ts";
import { encodeCall, type TradeCall, throughStakingProxy } from "./pins.ts";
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
  limit?: { price: string; unit: string; tolerance_percent: number; reference_price: string; price_after?: string };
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
  limit: { price: bigint; reference: bigint; unit: string; after?: bigint | undefined } | undefined;
  expected: { receive: bigint; unit: string } | undefined;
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

/** The pool's price just past a trade, times 1e9: TAO per alpha between the simulated trade and one a step larger. */
function slope(first: Simulation, second: Simulation): bigint | undefined {
  const [tao, alpha] = [second.tao - first.tao, second.alpha - first.alpha];
  return tao > 0n && alpha > 0n ? (tao * RAO) / alpha : undefined;
}

/**
 * Where a stake of `amount` takes the pool's price, by the runtime's own swap. The chain fails a trade whose price ends past
 * its limit and keeps the fee, so the signer measures it first.
 */
async function priceAfterStake(chain: Chain, netuid: number, amount: bigint, simulated: Simulation): Promise<bigint | undefined> {
  const next = await chain.simulateStake(netuid, amount + stepPast(amount, RAO)).catch(() => undefined);
  return next && slope(simulated, next);
}

async function priceAfterUnstake(
  chain: Chain,
  netuid: number,
  amount: bigint,
  price: bigint,
  simulated: Simulation,
): Promise<bigint | undefined> {
  const next = await chain.simulateUnstake(netuid, amount + stepPast(amount, price)).catch(() => undefined);
  return next && slope(simulated, next);
}

/** How far `to` sits from `from`, in percent with three decimals. */
function percentApart(from: bigint, to: bigint): string {
  const gap = to > from ? to - from : from - to;
  return (Number((gap * 100_000n) / from) / 1000).toString();
}

/** The position sold: the one the request names, or the only one the account holds on the subnet. */
function positionSold(positions: Position[], netuid: number, hotkey: string | undefined, account: string): Position {
  const held = positions.filter((position) => position.netuid === netuid);
  if (held.length === 0) throw new Refused(`${account} holds no position on subnet ${netuid}.`);
  if (hotkey !== undefined) {
    const named = held.find((position) => position.hotkey === hotkey);
    if (!named)
      throw new Refused(
        `${account} holds no position with ${hotkey} on subnet ${netuid}: it holds ${held.map((p) => p.hotkey).join(", ")}.`,
      );
    return named;
  }
  const [only] = held;
  if (held.length > 1 || !only)
    throw new Refused(
      `${account} holds ${held.length} positions on subnet ${netuid}: name the hotkey of the one to sell, among ${held.map((p) => p.hotkey).join(", ")}.`,
    );
  return only;
}

async function plan(chain: Chain, policy: Policy, request: TradeRequest, account: string, tolerancePercent: number): Promise<Plan> {
  const sell = netuidOf(request.sell, "sell");
  const buy = netuidOf(request.buy, "buy");
  if (sell === buy) throw new Refused("sell and buy are the same: a trade needs two different assets");
  for (const side of [sell, buy])
    if (side !== "tao" && policy.netuids !== null && !policy.netuids.includes(side))
      throw new Refused(`The policy does not allow subnet ${side}: its netuids are ${policy.netuids.join(", ") || "none"}.`);
  const bps = BigInt(Math.round(tolerancePercent * 100));
  const whole = request.amount === "all";
  const priced = async (netuid: number) => {
    const price = await chain.price(netuid);
    if (price <= 0n) throw new Refused(`Subnet ${netuid} has no pool price, so no limit can bound the trade.`);
    return price;
  };
  const floor = (price: bigint) => {
    const limit = (price * (10_000n - bps)) / 10_000n;
    if (limit <= 0n)
      throw new Refused("The price limit rounds to 0 rao, which the chain reads as no limit: nothing is signed without one.");
    return limit;
  };

  if (sell === "tao") {
    if (buy === "tao") throw new Refused("a trade needs two different assets");
    if (whole) throw new Refused('amount "all" sells a whole position: a stake names its amount of TAO');
    const hotkey = request.hotkey ?? policy.validators[0];
    if (hotkey === undefined) throw new Refused("The policy lists no validator to stake to.");
    if (!policy.validators.includes(hotkey))
      throw new Refused(`The policy does not allow staking to ${hotkey}: its validators are ${policy.validators.join(", ")}.`);
    const amount = toRao(request.amount);
    if (buy === 0)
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
    const price = await priced(buy);
    const limit = (price * (10_000n + bps) + 9_999n) / 10_000n;
    const simulated = await chain.simulateStake(buy, amount).catch(() => undefined);
    const after = simulated && (await priceAfterStake(chain, buy, amount, simulated));
    return {
      kind: "stake",
      hotkey,
      amount,
      call: { method: "add_stake_limit", hotkey: decodeAddress(hotkey), netuid: buy, amount, limit },
      limit: { price: limit, reference: price, unit: "TAO per alpha", after },
      expected: simulated && { receive: simulated.alpha, unit: unitOf(buy) },
      taoValue: amount,
      spends: amount,
    };
  }

  const position = positionSold(await chain.positions(account), sell, request.hotkey, account);
  const amount = whole ? position.stake : toRao(request.amount);
  if (amount > position.stake)
    throw new Refused(
      `The position with ${position.hotkey} on subnet ${sell} holds ${fromRao(position.stake)}, less than the ${fromRao(amount)} to sell.`,
    );
  const hotkey = decodeAddress(position.hotkey);

  if (buy === "tao") {
    if (sell === 0)
      return {
        kind: "unstake",
        hotkey: position.hotkey,
        amount,
        call: { method: "remove_stake", hotkey, netuid: 0, amount },
        limit: undefined,
        expected: { receive: amount, unit: "TAO" },
        taoValue: amount,
      };
    const price = await priced(sell);
    const limit = floor(price);
    const simulated = await chain.simulateUnstake(sell, amount).catch(() => undefined);
    const after = simulated && (await priceAfterUnstake(chain, sell, amount, price, simulated));
    return {
      kind: "unstake",
      hotkey: position.hotkey,
      amount,
      // The whole position goes with what it earns until inclusion, where a named amount would leave that behind.
      call: whole
        ? { method: "remove_stake_full_limit", hotkey, netuid: sell, limit }
        : { method: "remove_stake_limit", hotkey, netuid: sell, amount, limit },
      limit: { price: limit, reference: price, unit: "TAO per alpha", after },
      expected: simulated && { receive: simulated.tao, unit: "TAO" },
      taoValue: simulated?.tao ?? (amount * price) / RAO,
    };
  }

  if (sell === 0 || buy === 0)
    throw new Refused("A swap with root on one side has no price-limited call: unstake to free TAO, then stake, as two trades.");
  const [from, to] = [await priced(sell), await priced(buy)];
  const ratio = (from * RAO) / to;
  const limit = floor(ratio);
  const sold = await chain.simulateUnstake(sell, amount).catch(() => undefined);
  const bought = sold && (await chain.simulateStake(buy, sold.tao).catch(() => undefined));
  const fromAfter = sold && (await priceAfterUnstake(chain, sell, amount, from, sold));
  const toAfter = sold && bought && (await priceAfterStake(chain, buy, sold.tao, bought));
  const after = fromAfter && toAfter ? (fromAfter * RAO) / toAfter : undefined;
  return {
    kind: "swap",
    hotkey: position.hotkey,
    amount,
    call: { method: "swap_stake_limit", hotkey, origin: sell, destination: buy, amount, limit },
    limit: { price: limit, reference: ratio, unit: `alpha of subnet ${buy} per alpha of subnet ${sell}`, after },
    expected: bought && { receive: bought.alpha, unit: unitOf(buy) },
    taoValue: sold?.tao ?? (amount * from) / RAO,
  };
}

function journalUpdate(entry: JournalEntry, outcome: Outcome): JournalEntry {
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
 * Settles the journal's trades that were sent and not yet seen in a block: found, with their outcome, or expired once the chain
 * finalized past the last block they could land in. Returns the trades still settling.
 */
export async function settlePending(deps: Pick<TradeDeps, "chain" | "home">): Promise<JournalEntry[]> {
  const { chain, home } = deps;
  const pending = readJournal(home, chain.network).filter((entry) => entry.status === "submitted");
  if (pending.length === 0) return [];
  const best = await chain.bestNumber();
  const still: JournalEntry[] = [];
  for (const entry of pending) {
    const place = await chain.find(fromHex(entry.transaction), entry.birth + 1, Math.min(best, lastBlock(entry.birth)));
    if (place) appendJournal(home, chain.network, journalUpdate(entry, await chain.outcome(place)));
    else if ((await chain.finalizedHead()).number > lastBlock(entry.birth))
      appendJournal(home, chain.network, { ...entry, status: "expired", error: "never included: its lifetime ended" });
    else still.push(entry);
  }
  return still;
}

const queues = new Map<string, Promise<unknown>>();

/** Runs one trade at a time per wallet folder, so two never share a nonce or slip past the caps together. */
export function executeTrade(deps: TradeDeps, request: TradeRequest): Promise<TradeResult> {
  const previous = queues.get(deps.home) ?? Promise.resolve();
  const next = previous.then(
    () => run(deps, request),
    () => run(deps, request),
  );
  queues.set(
    deps.home,
    next.catch(() => undefined),
  );
  return next;
}

async function run(deps: TradeDeps, request: TradeRequest): Promise<TradeResult> {
  const { chain, home } = deps;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const network = chain.network;
  const policy = loadPolicy(home, network);
  const tolerance = request.tolerancePercent ?? policy.max_tolerance_percent;
  if (!(tolerance >= 0.01) || tolerance > policy.max_tolerance_percent)
    throw new Refused(`tolerance_percent must be from 0.01 to ${policy.max_tolerance_percent}, the policy's max_tolerance_percent.`);
  const signer = openWallet(home, deps.password);
  const account = policy.acts_for ?? signer.address;
  const viaProxy = account !== signer.address;

  const runtime = await chain.runtime();
  if (viaProxy) {
    const grants = await chain.proxies(account);
    if (!grants.some((grant) => grant.delegate === signer.address && grant.type === "Staking" && grant.delay === 0))
      throw new Refused(
        `${account} has not granted this wallet a Staking proxy. Its owner grants one with Proxy.add_proxy(${signer.address}, Staking, 0), such as btcli proxy add --delegate ${signer.address} --proxy-type Staking --delay 0.`,
      );
  }
  const planned = await plan(chain, policy, request, account, tolerance);

  const entries = readJournal(home, network);
  const spent = spentLastDay(entries, now());
  const cap = (tao: number) => BigInt(Math.round(tao * 1e9));
  const caps = {
    max_tao_per_trade: policy.max_tao_per_trade,
    max_tao_per_day: policy.max_tao_per_day,
    spent_tao_24h: fromRao(spent),
    policy_file: policyFile(home, network),
  };
  if (planned.taoValue > cap(policy.max_tao_per_trade))
    throw new Refused(
      `This trade is worth ${fromRao(planned.taoValue)} TAO, above the policy's max_tao_per_trade of ${policy.max_tao_per_trade}. Only the user raises it, in ${caps.policy_file}.`,
    );
  if (spent + planned.taoValue > cap(policy.max_tao_per_day))
    throw new Refused(
      `This trade is worth ${fromRao(planned.taoValue)} TAO and the last 24 hours already hold ${fromRao(spent)}, above the policy's max_tao_per_day of ${policy.max_tao_per_day}. Only the user raises it, in ${caps.policy_file}.`,
    );

  if (planned.spends !== undefined) {
    const free = await chain.free(account);
    if (free < planned.spends)
      throw new Refused(`${account} holds ${fromRao(free)} free TAO, less than the ${fromRao(planned.spends)} to stake.`);
  }

  // A stake's limit is a ceiling, a sale's a floor: either way the price must not end on the far side of it.
  const { limit } = planned;
  if (limit?.after !== undefined && (planned.kind === "stake" ? limit.after > limit.price : limit.after < limit.price))
    throw new Refused(
      `At this size the trade itself moves the price by about ${percentApart(limit.reference, limit.after)}%, past its ${tolerance}% tolerance: the chain would fail it and keep the fee, so nothing was signed. Lower the amount, or raise tolerance_percent, which the policy allows up to ${policy.max_tolerance_percent}.`,
    );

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
            tolerance_percent: tolerance,
            reference_price: fromRao(planned.limit.reference),
            ...(planned.limit.after === undefined ? {} : { price_after: fromRao(planned.limit.after) }),
          },
        }
      : {}),
    ...(planned.expected ? { expected: { receive: fromRao(planned.expected.receive), unit: planned.expected.unit } } : {}),
    tao_value: fromRao(planned.taoValue),
    caps,
    note: "Nothing was signed: a dry run checks the policy and prices the trade.",
  };
  if (request.dryRun) return result;

  if ((await settlePending(deps)).length > 0)
    throw new Refused("An earlier trade of this wallet is still settling: call get_wallet in a minute, then try again.");
  if ((await chain.free(signer.address)) === 0n)
    throw new Refused(`The wallet ${signer.address} holds no TAO to pay the transaction fee: the user funds it first.`);

  const inner = encodeCall(planned.call);
  const birth = await chain.finalizedHead();
  const signed = signTransaction(
    runtime.metadata.extrinsic.extensions,
    viaProxy ? throughStakingProxy(decodeAddress(account), inner) : inner,
    signer,
    {
      specVersion: runtime.specVersion,
      transactionVersion: runtime.transactionVersion,
      genesisHash: fromHex(NETWORKS[network].genesisHash),
      birth: { number: birth.number, hash: fromHex(birth.hash) },
      nonce: await chain.nonce(signer.address),
    },
  );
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

  try {
    await chain.submit(signed.bytes);
  } catch (caught) {
    if (caught instanceof RpcError && caught.code !== undefined) {
      chain.forgetRuntime();
      const error = refusalText(caught);
      appendJournal(home, network, { ...entry, status: "refused", error });
      return {
        ...result,
        status: "refused",
        error,
        note: "The node refused the transaction before any block: nothing moved, and no fee was paid.",
      };
    }
    // No answer is not a refusal: the transaction may have reached the node, so it is followed like any other.
  }

  const until = Date.now() + (deps.watchMs ?? 45_000);
  let next = birth.number + 1;
  while (Date.now() < until) {
    const best = await chain.bestNumber().catch(() => next - 1);
    const place =
      best >= next ? await chain.find(signed.bytes, next, Math.min(best, lastBlock(birth.number))).catch(() => undefined) : undefined;
    // A block that holds the transaction and cannot be read yet is read again: the journal keeps the trade as sent until then.
    const outcome = place && (await chain.outcome(place).catch(() => undefined));
    if (outcome) {
      const settled = journalUpdate(entry, outcome);
      appendJournal(home, network, settled);
      const explorer = NETWORKS[network].explorer;
      const placed = { ...result, block: outcome.block, ...(explorer ? { url: `${explorer}${outcome.block}-${outcome.index}` } : {}) };
      if (!outcome.success)
        return {
          ...placed,
          status: "failed",
          error: outcome.error,
          note: "The transaction entered a block and its call failed: nothing was traded, and the fee was paid.",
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
        note: `Included in block ${outcome.block}, not yet final.`,
      };
    }
    // The newest blocks can still be replaced, so they are read again.
    next = Math.max(next, best - 1);
    await sleep(4000);
  }
  return {
    ...result,
    status: "submitted",
    note: `Sent, and not seen in a block yet: it can land until block ${lastBlock(birth.number)}. get_wallet settles it and shows the outcome; do not send the trade again before.`,
  };
}
