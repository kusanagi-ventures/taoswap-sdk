/** What the signer reads from a Bittensor node and sends to it. */
import { blake2b128, decodeAddress, encodeAddress, twox64, twox128 } from "./hash.ts";
import {
  type Decoded,
  decodeAll,
  isEnum,
  type Metadata,
  moduleErrorName,
  palletNamed,
  parseMetadata,
  type StorageEntry,
  storageNamed,
} from "./metadata.ts";
import { ERA_PERIOD, RuntimeMismatch, TRANSACTION_VERSION, verifyPins } from "./pins.ts";
import { type Rpc, RpcError, said } from "./rpc.ts";
import { concat, fromHex, toHex, u16, u64 } from "./scale.ts";

/** The chains this package signs for, each pinned to its genesis: a node of any other chain is refused. */
export const NETWORKS = {
  finney: {
    name: "Bittensor",
    genesisHash: "0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03",
    rpc: "https://entrypoint-finney.opentensor.ai:443",
    /** Taoswap's validator (Kusanagi), the default of a new policy. */
    validator: "5CszMVts9ueMUSKdAwLFSLT7u4oyxN7fUBpo8Z3ETw1ggMUV",
    explorer: "https://taoswap.org/extrinsics/",
  },
  testnet: {
    name: "Bittensor testnet",
    genesisHash: "0x8f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd978263105",
    rpc: "https://test.finney.opentensor.ai:443",
    validator: "5Ckdcm5X2EMe8q3V5EH3A6bhNpUEd8ZM61dwfxECjuJLfMUV",
    explorer: undefined,
  },
} as const;

export type NetworkId = keyof typeof NETWORKS;

/** How long a runtime version read from the node is trusted, public nodes limiting how often they are asked. */
const RUNTIME_TTL_MS = 300_000;

export const isNetworkId = (value: unknown): value is NetworkId => value === "finney" || value === "testnet";

/** Where the runtime's code is stored, `:code`. */
const CODE_KEY = "0x3a636f6465";

const isU32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const isHash = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);

/** The node does not hold the block it was asked about: an endpoint can spread its requests over several, some behind the others. */
export class UnknownBlock extends RpcError {}

export interface Runtime {
  specVersion: number;
  transactionVersion: number;
  /** The hash of the code the metadata was read beside. */
  code: string;
  metadata: Metadata;
}

export interface Position {
  hotkey: string;
  netuid: number;
  /** Alpha staked, in rao; TAO on root. */
  stake: bigint;
}

export interface Simulation {
  /** TAO that entered the pool, the fee taken off, or that left it, in rao. */
  tao: bigint;
  /** Alpha that left the pool, or that entered it, the fee taken off, in rao. */
  alpha: bigint;
}

export interface ProxyGrant {
  delegate: string;
  type: string;
  delay: number;
}

export interface StakeEvent {
  name: "StakeAdded" | "StakeRemoved";
  coldkey: string;
  hotkey: string;
  tao: bigint;
  alpha: bigint;
  netuid: number;
}

export type Outcome =
  | { success: true; block: number; blockHash: string; index: number; events: StakeEvent[] }
  | { success: false; block: number; blockHash: string; index: number; error: string };

/** The node's custom reasons to refuse a transaction before it enters a block (subtensor's CustomTransactionError). */
const CUSTOM_REFUSALS: Record<number, string> = {
  1: "StakeAmountTooLow: the amount is under the chain's minimum stake",
  2: "BalanceTooLow: the account does not hold the amount and its fee",
  3: "SubnetNotExists: the subnet does not exist",
  4: "HotkeyAccountDoesntExist: the hotkey is not a registered account",
  5: "NotEnoughStakeToWithdraw: the position holds less than the amount",
  6: "RateLimitExceeded: the chain's rate limit for this account, retry in a few blocks",
  7: "InsufficientLiquidity: the pool cannot fill this amount",
  8: "SlippageTooHigh: the trade would move the price past its limit, so lower the amount or raise the tolerance",
  9: "TransferDisallowed",
  10: "HotKeyNotRegisteredInNetwork: the hotkey is not registered on the subnet",
  14: "ZeroMaxAmount: the price already sits past the limit, so nothing can fill",
  22: "InvalidRealAccount: the account acted for is not valid",
};

/** Why a node refused a transaction, in words: its custom code decoded where it carries one. */
export function refusalText(error: RpcError): string {
  const detail = typeof error.data === "string" ? error.data : "";
  const custom = /Custom error: (\d{1,3})\b/.exec(detail);
  if (custom) return CUSTOM_REFUSALS[Number(custom[1])] ?? `the chain's custom error ${custom[1]}`;
  return detail ? said(detail) : error.message;
}

function field(value: Decoded, name: string): Decoded {
  if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Uint8Array || isEnum(value))
    throw new Error(`the runtime's answer has no ${name}`);
  const found = value[name];
  if (found === undefined) throw new Error(`the runtime's answer has no ${name}`);
  return found;
}

function amount(value: Decoded, what: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`${what} is not an amount in the runtime's answer`);
}

function accountOf(value: Decoded, what: string): string {
  if (value instanceof Uint8Array && value.length === 32) return encodeAddress(value);
  throw new Error(`${what} is not an account in the runtime's answer`);
}

function dispatchErrorText(metadata: Metadata, error: Decoded): string {
  if (!isEnum(error)) return "an error the signer cannot read";
  if (error.name === "Module") {
    const index = field(error.value, "index");
    const code = field(error.value, "error");
    if (typeof index === "number" && code instanceof Uint8Array) return said(moduleErrorName(metadata, index, code[0] ?? 0));
  }
  return said(isEnum(error.value) ? `${error.name}.${error.value.name}` : error.name);
}

export class Chain {
  readonly network: NetworkId;
  readonly rpc: Rpc;
  private cached: Runtime | undefined;
  private versionReadAt = Number.NEGATIVE_INFINITY;
  private events: { blockHash: string; records: Decoded } | undefined;
  private genesisChecked = false;

  constructor(network: NetworkId, rpc: Rpc) {
    this.network = network;
    this.rpc = rpc;
  }

  /**
   * The node's runtime, its pins verified: read once per runtime version and code, both asked again after RUNTIME_TTL_MS. A
   * transaction signed for a version the chain just left is refused by the node, and `forgetRuntime` then reads the new one.
   */
  async runtime(): Promise<Runtime> {
    if (this.cached && performance.now() - this.versionReadAt < RUNTIME_TTL_MS) return this.cached;
    if (!this.genesisChecked) {
      const genesis = await this.rpc.call<string>("chain_getBlockHash", [0]);
      if (genesis !== NETWORKS[this.network].genesisHash)
        throw new Error(`${this.rpc.host} serves another chain than ${NETWORKS[this.network].name}: nothing is signed for it`);
      this.genesisChecked = true;
    }
    // One block for the version, the code and the metadata: an endpoint that spreads its requests over several nodes could
    // otherwise pair a new version with the metadata of the runtime before it, which passed the pins.
    const at = await this.rpc.call<string>("chain_getFinalizedHead");
    const version = await this.rpc.call<{ specVersion?: unknown; transactionVersion?: unknown } | null>("state_getRuntimeVersion", [at]);
    const code = await this.rpc.call<unknown>("state_getStorageHash", [CODE_KEY, at]);
    const { specVersion, transactionVersion } = version ?? {};
    if (!isU32(specVersion) || !isU32(transactionVersion) || !isHash(code))
      throw new Error(`${this.rpc.host} gave no readable runtime version: nothing is signed without one`);
    const known = this.cached;
    if (known && known.specVersion === specVersion && known.transactionVersion === transactionVersion && known.code === code) {
      this.versionReadAt = performance.now();
      return known;
    }
    // A runtime that fails a check below leaves none trusted, not the one before it.
    this.cached = undefined;
    if (transactionVersion !== TRANSACTION_VERSION)
      throw new RuntimeMismatch(`the transaction version is ${transactionVersion}, pinned as ${TRANSACTION_VERSION}`);
    const metadata = parseMetadata(fromHex(await this.rpc.call<string>("state_call", ["Metadata_metadata_at_version", "0x0f000000", at])));
    verifyPins(metadata);
    this.cached = { specVersion, transactionVersion, code, metadata };
    this.versionReadAt = performance.now();
    return this.cached;
  }

  forgetRuntime(): void {
    this.versionReadAt = Number.NEGATIVE_INFINITY;
  }

  private async api(name: string, args: Uint8Array, at?: string): Promise<Decoded> {
    const { metadata } = await this.runtime();
    const method = metadata.apis.get(name);
    if (!method) throw new Error(`the runtime has no ${name}`);
    const params = [name, toHex(args), ...(at === undefined ? [] : [at])];
    const answer = await this.rpc.call<string>("state_call", params).catch((caught: unknown) => {
      if (at === undefined || !(caught instanceof RpcError) || !/unknown ?block/i.test(caught.message)) throw caught;
      throw new UnknownBlock(`${this.rpc.host} does not hold the newest block it named: nothing is signed. Try again in a moment.`);
    });
    return decodeAll(metadata, method.output, fromHex(answer));
  }

  private storageKey(entry: StorageEntry, pallet: string, key?: Uint8Array): string {
    const prefix = concat(twox128(new TextEncoder().encode(pallet)), twox128(new TextEncoder().encode(entry.name)));
    if (key === undefined) return toHex(prefix);
    const [hasher] = entry.hashers;
    const hashed =
      hasher === "Blake2_128Concat" ? concat(blake2b128(key), key) : hasher === "Twox64Concat" ? concat(twox64(key), key) : undefined;
    if (!hashed || entry.hashers.length !== 1) throw new Error(`${pallet}.${entry.name} is keyed in a way the signer does not read`);
    return toHex(concat(prefix, hashed));
  }

  private async storage(pallet: string, name: string, key?: Uint8Array, at?: string): Promise<Decoded> {
    const { metadata } = await this.runtime();
    const entry = storageNamed(metadata, pallet, name);
    const storageKey = this.storageKey(entry, pallet, key);
    const raw = await this.rpc.call<string | null>("state_getStorage", at ? [storageKey, at] : [storageKey]);
    return decodeAll(metadata, entry.value, raw === null ? entry.fallback : fromHex(raw));
  }

  async finalizedHead(): Promise<{ number: number; hash: string }> {
    const hash = await this.rpc.call<string>("chain_getFinalizedHead");
    const header = await this.rpc.call<{ number: string }>("chain_getHeader", [hash]);
    return { number: Number.parseInt(header.number, 16), hash };
  }

  /** The newest block's hash, for the reads that have to agree with each other. */
  async bestHash(): Promise<string> {
    const hash = await this.rpc.call<unknown>("chain_getBlockHash");
    if (!isHash(hash)) throw new Error(`${this.rpc.host} gave no readable block hash: nothing is priced without one`);
    return hash;
  }

  async bestNumber(): Promise<number> {
    return Number.parseInt((await this.rpc.call<{ number: string }>("chain_getHeader")).number, 16);
  }

  /** The account's next nonce, counting what already waits in the node's pool. */
  async nonce(address: string): Promise<number> {
    const next = await this.rpc.call<unknown>("system_accountNextIndex", [address]);
    if (!isU32(next)) throw new Error(`${this.rpc.host} gave no readable nonce: nothing is signed without one`);
    return next;
  }

  /** Free TAO, in rao. */
  async free(address: string): Promise<bigint> {
    const info = await this.storage("System", "Account", decodeAddress(address));
    return amount(field(field(info, "data"), "free"), "the free balance");
  }

  /** TAO per alpha of a subnet's pool, times 1e9; 0 for a subnet without a price. */
  async price(netuid: number, at: string): Promise<bigint> {
    return amount(await this.api("SwapRuntimeApi_current_alpha_price", u16(netuid), at), "the price");
  }

  /** The least TAO the chain takes in a stake, a swap or the sale of part of a position, in rao; 0 when the runtime states none. */
  async minimumTrade(): Promise<bigint> {
    const { metadata } = await this.runtime();
    const stated = palletNamed(metadata, "SubtensorModule").constants.find((constant) => constant.name === "InitialMinStake");
    return stated === undefined ? 0n : amount(decodeAll(metadata, stated.type, stated.value), "the minimum stake");
  }

  private async simulate(name: string, netuid: number, paid: bigint, at: string): Promise<Simulation> {
    const result = await this.api(name, concat(u16(netuid), u64(paid)), at);
    return { tao: amount(field(result, "tao_amount"), "the TAO amount"), alpha: amount(field(result, "alpha_amount"), "the alpha amount") };
  }

  /** What `tao` rao would buy on the subnet at the block `at`, by the runtime's own swap, fee included. */
  simulateStake(netuid: number, tao: bigint, at: string): Promise<Simulation> {
    return this.simulate("SwapRuntimeApi_sim_swap_tao_for_alpha", netuid, tao, at);
  }

  /** What `alpha` rao would sell for on the subnet at the block `at`, by the runtime's own swap, fee included. */
  simulateUnstake(netuid: number, alpha: bigint, at: string): Promise<Simulation> {
    return this.simulate("SwapRuntimeApi_sim_swap_alpha_for_tao", netuid, alpha, at);
  }

  /** The coldkey's positions that hold something. */
  async positions(coldkey: string, at?: string): Promise<Position[]> {
    const rows = await this.api("StakeInfoRuntimeApi_get_stake_info_for_coldkey", decodeAddress(coldkey), at);
    if (!Array.isArray(rows)) throw new Error("the runtime's positions are not a list");
    return rows
      .map((row) => {
        const netuid = field(row, "netuid");
        if (typeof netuid !== "number") throw new Error("a position's netuid is not a number in the runtime's answer");
        return {
          hotkey: accountOf(field(row, "hotkey"), "a position's hotkey"),
          netuid,
          stake: amount(field(row, "stake"), "a position's stake"),
        };
      })
      .filter((position) => position.stake > 0n);
  }

  /** The proxies `real` granted. */
  async proxies(real: string): Promise<ProxyGrant[]> {
    const stored = await this.storage("Proxy", "Proxies", decodeAddress(real));
    const grants = Array.isArray(stored) ? stored[0] : undefined;
    if (!Array.isArray(grants)) throw new Error("the runtime's proxies are not a list");
    return grants.map((grant) => {
      const type = field(grant, "proxy_type");
      const delay = field(grant, "delay");
      if (!isEnum(type) || typeof delay !== "number") throw new Error("a proxy grant is not readable in the runtime's answer");
      return { delegate: accountOf(field(grant, "delegate"), "a proxy's delegate"), type: type.name, delay };
    });
  }

  /** Sends a signed transaction to the node's pool. Throws an RpcError with a code when the node refuses it, without one when no answer came. */
  submit(transaction: Uint8Array): Promise<string> {
    return this.rpc.call<string>("author_submitExtrinsic", [toHex(transaction)]);
  }

  /**
   * Where `transaction` landed among the blocks `from` to `to`, undefined when none of them holds it. A block the node does not
   * serve throws: a node behind the others says nothing of what the block holds. The blocks read without it join `searched`, and
   * are not read again.
   */
  async find(
    transaction: Uint8Array,
    from: number,
    to: number,
    searched = new Set<string>(),
  ): Promise<{ block: number; blockHash: string; index: number } | undefined> {
    const wanted = toHex(transaction);
    for (let block = from; block <= to; block++) {
      const blockHash = await this.rpc.call<string | null>("chain_getBlockHash", [block]);
      if (!blockHash) throw new RpcError(`${this.rpc.host} does not serve block ${block} yet`);
      if (searched.has(blockHash)) continue;
      const body = await this.rpc.call<{ block: { extrinsics: string[] } }>("chain_getBlock", [blockHash]);
      const index = body.block.extrinsics.indexOf(wanted);
      if (index >= 0) return { block, blockHash, index };
      searched.add(blockHash);
    }
    return undefined;
  }

  /** What the transaction at `index` of the block did, from the block's events: an included transaction can still have failed. */
  async outcome(place: { block: number; blockHash: string; index: number }): Promise<Outcome> {
    const { metadata } = await this.runtime();
    if (this.events?.blockHash !== place.blockHash)
      this.events = { blockHash: place.blockHash, records: await this.storage("System", "Events", undefined, place.blockHash) };
    const { records } = this.events;
    if (!Array.isArray(records)) throw new Error("the block's events are not a list");
    const events: StakeEvent[] = [];
    let failure: string | undefined;
    let settled = false;
    for (const record of records) {
      const phase = field(record, "phase");
      if (!isEnum(phase) || phase.name !== "ApplyExtrinsic" || phase.value !== place.index) continue;
      const event = field(record, "event");
      if (!isEnum(event) || !isEnum(event.value)) continue;
      const { name, value } = event.value;
      if (event.name === "System" && name === "ExtrinsicSuccess") settled = true;
      if (event.name === "System" && name === "ExtrinsicFailed") {
        settled = true;
        failure = dispatchErrorText(metadata, field(value, "dispatch_error"));
      }
      // Proxy.proxy succeeds whatever its inner call did: the inner call's result is in this event.
      if (event.name === "Proxy" && name === "ProxyExecuted" && isEnum(value) && value.name === "Err")
        failure ??= dispatchErrorText(metadata, value.value);
      if (event.name === "SubtensorModule" && (name === "StakeAdded" || name === "StakeRemoved") && Array.isArray(value)) {
        const [coldkey, hotkey, tao, alpha, netuid] = value;
        if (typeof netuid !== "number") throw new Error(`${name}'s netuid is not a number`);
        events.push({
          name,
          coldkey: accountOf(coldkey ?? null, `${name}'s coldkey`),
          hotkey: accountOf(hotkey ?? null, `${name}'s hotkey`),
          tao: amount(tao ?? null, `${name}'s TAO`),
          alpha: amount(alpha ?? null, `${name}'s alpha`),
          netuid,
        });
      }
    }
    if (!settled) throw new Error("the block's events do not say whether the transaction succeeded");
    return failure === undefined ? { success: true, ...place, events } : { success: false, ...place, error: failure };
  }
}

/** The last block a transaction born at `birth` can land in: it lives through ERA_PERIOD blocks, its birth being the first. */
export const lastBlock = (birth: number) => birth + ERA_PERIOD - 1;

export { RpcError };
