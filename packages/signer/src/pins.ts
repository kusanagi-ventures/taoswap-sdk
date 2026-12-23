/**
 * The only calls this package signs, pinned: their pallet and call indices, their arguments' names and layouts. A node's metadata
 * never decides the bytes signed; it can only disagree with a pin, and then nothing is signed until the package is updated.
 */
import { type Decoded, decodeAll, isEnum, type Metadata, palletNamed, shape, storageNamed, variantsOf } from "./metadata.ts";
import { quoted, said } from "./rpc.ts";
import { bool, compact, concat, equal, u8, u16, u32, u64 } from "./scale.ts";

const ACCOUNT = "[u8;32]";

interface Pin {
  pallet: string;
  palletIndex: number;
  callIndex: number;
  args: readonly (readonly [name: string, layout: string])[];
}

const HOTKEY = ["hotkey", ACCOUNT] as const;
const NETUID = ["netuid", "u16"] as const;
const LIMIT = ["limit_price", "u64"] as const;
const PARTIAL = ["allow_partial", "bool"] as const;

export const PINS = {
  add_stake: { pallet: "SubtensorModule", palletIndex: 7, callIndex: 2, args: [HOTKEY, NETUID, ["amount_staked", "u64"]] },
  add_stake_limit: {
    pallet: "SubtensorModule",
    palletIndex: 7,
    callIndex: 88,
    args: [HOTKEY, NETUID, ["amount_staked", "u64"], LIMIT, PARTIAL],
  },
  remove_stake: { pallet: "SubtensorModule", palletIndex: 7, callIndex: 3, args: [HOTKEY, NETUID, ["amount_unstaked", "u64"]] },
  remove_stake_limit: {
    pallet: "SubtensorModule",
    palletIndex: 7,
    callIndex: 89,
    args: [HOTKEY, NETUID, ["amount_unstaked", "u64"], LIMIT, PARTIAL],
  },
  remove_stake_full_limit: {
    pallet: "SubtensorModule",
    palletIndex: 7,
    callIndex: 103,
    args: [HOTKEY, NETUID, ["limit_price", "Option<u64>"]],
  },
  swap_stake_limit: {
    pallet: "SubtensorModule",
    palletIndex: 7,
    callIndex: 90,
    args: [HOTKEY, ["origin_netuid", "u16"], ["destination_netuid", "u16"], ["alpha_amount", "u64"], LIMIT, PARTIAL],
  },
  proxy: {
    pallet: "Proxy",
    palletIndex: 16,
    callIndex: 0,
    args: [
      ["real", "enum:MultiAddress"],
      ["force_proxy_type", "Option<enum:ProxyType>"],
      ["call", "enum:RuntimeCall"],
    ],
  },
} as const satisfies Record<string, Pin>;

/** `ProxyType::Staking`: stake, unstake, move and swap, never a transfer. */
const STAKING_PROXY = { name: "Staking", index: 8 } as const;
const ADDRESS_ID = { name: "Id", index: 0 } as const;
const SR25519 = { name: "Sr25519", index: 1 } as const;
const HASH_DISABLED = { name: "Disabled", index: 0 } as const;

/**
 * The runtime's transaction version, which its maintainers raise when a call's index or arguments change. It is part of every
 * signature, so a runtime that raised it refuses what this package signs, whatever a node says of that runtime.
 */
export const TRANSACTION_VERSION = 3;

/**
 * The transaction extensions that add bytes, in the runtime's order: to the transaction (`extra`) and to the signed payload alone
 * (`implicit`). The chain reads the era, the nonce and the tip by their place, so `extensionBytes` writes them in this order.
 */
const EXTENSIONS: readonly { identifier: string; extra: string; implicit: string }[] = [
  { identifier: "CheckSpecVersion", extra: "()", implicit: "u32" },
  { identifier: "CheckTxVersion", extra: "()", implicit: "u32" },
  { identifier: "CheckGenesis", extra: "()", implicit: ACCOUNT },
  { identifier: "CheckMortality", extra: "enum:Era", implicit: ACCOUNT },
  { identifier: "CheckNonce", extra: "Compact<u32>", implicit: "()" },
  { identifier: "ChargeTransactionPayment", extra: "Compact<u64>", implicit: "()" },
  { identifier: "CheckMetadataHash", extra: "enum:Mode", implicit: `Option<${ACCOUNT}>` },
];

/** The runtime API methods read, with their arguments' layouts; their answers are decoded by the metadata and checked where read. */
const APIS: Record<string, readonly string[]> = {
  SwapRuntimeApi_current_alpha_price: ["u16"],
  SwapRuntimeApi_sim_swap_tao_for_alpha: ["u16", "u64"],
  SwapRuntimeApi_sim_swap_alpha_for_tao: ["u16", "u64"],
  StakeInfoRuntimeApi_get_stake_info_for_coldkey: [ACCOUNT],
};

const STORAGE: readonly (readonly [pallet: string, name: string, hashers: string, key: string | undefined])[] = [
  ["System", "Account", "Blake2_128Concat", ACCOUNT],
  ["System", "Events", "", undefined],
  ["Proxy", "Proxies", "Twox64Concat", ACCOUNT],
];

const CONSTANTS: readonly (readonly [pallet: string, name: string, type: string])[] = [["SubtensorModule", "InitialMinStake", "u64"]];

export class RuntimeMismatch extends Error {
  override readonly name = "RuntimeMismatch";
  constructor(what: string) {
    super(`${what}. This runtime is not the one taoswap-signer was written for, so nothing is signed: update taoswap-signer.`);
  }
}

/** Throws unless the runtime describes every pinned call, extension, API, storage and constant exactly as pinned. */
export function verifyPins(metadata: Metadata): void {
  const differs = (what: string, found: unknown, pinned: unknown) =>
    new RuntimeMismatch(`${what} is pinned as ${String(pinned)}, and ${said(String(found))}`);
  for (const [name, pin] of Object.entries(PINS) as [string, Pin][]) {
    const pallet = palletNamed(metadata, pin.pallet);
    if (pallet.index !== pin.palletIndex) throw differs(`the index of pallet ${pin.pallet}`, pallet.index, pin.palletIndex);
    if (pallet.calls === undefined) throw new RuntimeMismatch(`pallet ${pin.pallet} has no calls`);
    const outer = variantsOf(metadata, metadata.extrinsic.call).find((variant) => variant.name === pin.pallet);
    if (outer?.index !== pin.palletIndex || outer.fields.length !== 1 || outer.fields[0]?.type !== pallet.calls)
      throw new RuntimeMismatch(`a call does not reach pallet ${pin.pallet} at index ${pin.palletIndex}`);
    const call = variantsOf(metadata, pallet.calls).find((variant) => variant.name === name);
    if (!call) throw new RuntimeMismatch(`the runtime has no ${pin.pallet}.${name}`);
    if (call.index !== pin.callIndex) throw differs(`the index of ${pin.pallet}.${name}`, call.index, pin.callIndex);
    const found = call.fields.map((field) => `${field.name}:${shape(metadata, field.type)}`).join(", ");
    const pinned = pin.args.map(([arg, layout]) => `${arg}:${layout}`).join(", ");
    if (found !== pinned) throw differs(`${pin.pallet}.${name}`, `(${found})`, `(${pinned})`);
  }

  const proxyCall = variantsOf(metadata, palletNamed(metadata, "Proxy").calls ?? -1).find((variant) => variant.name === "proxy");
  const [real, forced] = proxyCall?.fields ?? [];
  const has = (type: number | undefined, pin: { name: string; index: number }, layout?: string) => {
    const variant = type === undefined ? undefined : variantsOf(metadata, type).find((v) => v.name === pin.name);
    const [field, ...more] = variant?.fields ?? [];
    if (variant?.index !== pin.index || more.length > 0) return false;
    return layout === undefined ? field === undefined : field !== undefined && shape(metadata, field.type) === layout;
  };
  if (!has(real?.type, ADDRESS_ID, ACCOUNT)) throw new RuntimeMismatch("MultiAddress::Id is not variant 0 holding an account");
  const some = forced === undefined ? undefined : variantsOf(metadata, forced.type).find((v) => v.name === "Some")?.fields[0];
  if (!has(some?.type, STAKING_PROXY)) throw new RuntimeMismatch(`ProxyType::Staking is not variant ${STAKING_PROXY.index}`);

  const { extrinsic } = metadata;
  if (extrinsic.version !== 4) throw differs("the transaction format", `version ${extrinsic.version}`, "version 4");
  if (!has(extrinsic.address, ADDRESS_ID, ACCOUNT)) throw new RuntimeMismatch("a transaction's sender is not a MultiAddress::Id");
  if (!has(extrinsic.signature, SR25519, "[u8;64]")) throw new RuntimeMismatch("MultiSignature::Sr25519 is not variant 1 holding 64 bytes");
  const placed: string[] = [];
  for (const extension of extrinsic.extensions) {
    const known = EXTENSIONS.find((each) => each.identifier === extension.identifier);
    if (known) placed.push(known.identifier);
    const pinned = known ?? { extra: "()", implicit: "()" };
    const found = { extra: shape(metadata, extension.extra), implicit: shape(metadata, extension.implicit) };
    if (found.extra !== pinned.extra || found.implicit !== pinned.implicit)
      throw differs(
        `the transaction extension ${quoted(extension.identifier)}`,
        `${found.extra} and ${found.implicit}`,
        `${pinned.extra} and ${pinned.implicit}`,
      );
    // An era is written as two bytes: every lifetime but the endless one is a variant holding one byte.
    if (extension.identifier === "CheckMortality") {
      const mortal = variantsOf(metadata, extension.extra).filter((variant) => variant.index !== 0);
      const oneByte = mortal.every((variant) => variant.fields.length === 1 && shape(metadata, variant.fields[0]?.type ?? -1) === "u8");
      if (mortal.length !== 255 || !oneByte) throw new RuntimeMismatch("a transaction's lifetime is not written as two bytes");
    }
    if (extension.identifier === "CheckMetadataHash" && !has(extension.extra, HASH_DISABLED))
      throw new RuntimeMismatch("CheckMetadataHash's mode Disabled is not variant 0");
  }
  const order = EXTENSIONS.map((each) => each.identifier).join(", ");
  if (placed.join(", ") !== order) throw differs("the order of the transaction extensions", placed.join(", "), order);

  for (const [name, inputs] of Object.entries(APIS)) {
    const method = metadata.apis.get(name);
    if (!method) throw new RuntimeMismatch(`the runtime has no ${name}`);
    const found = method.inputs.map((input) => shape(metadata, input.type)).join(", ");
    if (found !== inputs.join(", ")) throw differs(`the arguments of ${name}`, `(${found})`, `(${inputs.join(", ")})`);
  }
  for (const [pallet, name, hashers, key] of STORAGE) {
    const entry = storageNamed(metadata, pallet, name);
    const foundKey = entry.key === undefined ? undefined : shape(metadata, entry.key);
    if (entry.hashers.join(",") !== hashers || foundKey !== key)
      throw differs(`the key of ${pallet}.${name}`, `${entry.hashers.join(",")}(${foundKey})`, `${hashers}(${key})`);
  }
  for (const [pallet, name, type] of CONSTANTS) {
    const constant = palletNamed(metadata, pallet).constants.find((each) => each.name === name);
    if (!constant) throw new RuntimeMismatch(`the runtime has no ${pallet}.${name} constant`);
    const found = shape(metadata, constant.type);
    if (found !== type) throw differs(`the constant ${pallet}.${name}`, found, type);
  }
}

/** A trade as the one pinned call that carries it: amounts in rao, a limit in rao per alpha (alpha per alpha times 1e9 on a swap). */
export type TradeCall =
  | { method: "add_stake" | "remove_stake"; hotkey: Uint8Array; netuid: number; amount: bigint }
  | { method: "add_stake_limit" | "remove_stake_limit"; hotkey: Uint8Array; netuid: number; amount: bigint; limit: bigint }
  | { method: "remove_stake_full_limit"; hotkey: Uint8Array; netuid: number; limit: bigint }
  | { method: "swap_stake_limit"; hotkey: Uint8Array; origin: number; destination: number; amount: bigint; limit: bigint };

function head(method: keyof typeof PINS): Uint8Array {
  return Uint8Array.of(PINS[method].palletIndex, PINS[method].callIndex);
}

function account(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== 32) throw new RangeError("an account is 32 bytes");
  return bytes;
}

/** A subnet with a pool: root trades one for one with free TAO, and this signer makes a swap with root as two trades. */
function pool(netuid: number): Uint8Array {
  if (!Number.isInteger(netuid) || netuid < 1 || netuid > 0xffff)
    throw new RangeError("a price-limited call needs a subnet from 1 to 65535");
  return u16(netuid);
}

function positive(value: bigint, what: string): Uint8Array {
  if (value <= 0n) throw new RangeError(`${what} must be above 0`);
  return u64(value);
}

/**
 * The call's bytes. A price limit is never 0, which the chain reads as none, and allow_partial is always off, so a trade fills
 * whole within its limit or fails; the two calls without a limit exist for root alone.
 */
export function encodeCall(call: TradeCall): Uint8Array {
  const hotkey = account(call.hotkey);
  switch (call.method) {
    case "add_stake":
    case "remove_stake":
      if (call.netuid !== 0) throw new RangeError(`${call.method} is signed for root alone: a subnet takes a price limit`);
      return concat(head(call.method), hotkey, u16(0), positive(call.amount, "the amount"));
    case "add_stake_limit":
    case "remove_stake_limit":
      return concat(
        head(call.method),
        hotkey,
        pool(call.netuid),
        positive(call.amount, "the amount"),
        positive(call.limit, "the price limit"),
        bool(false),
      );
    case "remove_stake_full_limit":
      return concat(head(call.method), hotkey, pool(call.netuid), u8(1), positive(call.limit, "the price limit"));
    case "swap_stake_limit":
      if (call.origin === call.destination) throw new RangeError("a swap needs two different subnets");
      return concat(
        head(call.method),
        hotkey,
        pool(call.origin),
        pool(call.destination),
        positive(call.amount, "the amount"),
        positive(call.limit, "the price limit"),
        bool(false),
      );
  }
}

/** `Proxy.proxy(real, Some(Staking), call)`: the call run for `real` under the one proxy type that cannot transfer. */
export function throughStakingProxy(real: Uint8Array, call: Uint8Array): Uint8Array {
  return concat(head("proxy"), u8(ADDRESS_ID.index), account(real), u8(1), u8(STAKING_PROXY.index), call);
}

/** The trade's arguments by the names the runtime gives them, in its order. */
function argumentsOf(call: TradeCall): [name: string, value: Decoded][] {
  const hotkey: [string, Decoded] = ["hotkey", call.hotkey];
  switch (call.method) {
    case "add_stake":
      return [hotkey, ["netuid", call.netuid], ["amount_staked", call.amount]];
    case "remove_stake":
      return [hotkey, ["netuid", call.netuid], ["amount_unstaked", call.amount]];
    case "add_stake_limit":
      return [hotkey, ["netuid", call.netuid], ["amount_staked", call.amount], ["limit_price", call.limit], ["allow_partial", false]];
    case "remove_stake_limit":
      return [hotkey, ["netuid", call.netuid], ["amount_unstaked", call.amount], ["limit_price", call.limit], ["allow_partial", false]];
    case "remove_stake_full_limit":
      return [hotkey, ["netuid", call.netuid], ["limit_price", call.limit]];
    case "swap_stake_limit":
      return [
        hotkey,
        ["origin_netuid", call.origin],
        ["destination_netuid", call.destination],
        ["alpha_amount", call.amount],
        ["limit_price", call.limit],
        ["allow_partial", false],
      ];
  }
}

const isRecord = (value: Decoded): value is { [field: string]: Decoded } =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array) && !isEnum(value);

const sameValue = (found: Decoded | undefined, wanted: Decoded) =>
  wanted instanceof Uint8Array ? found instanceof Uint8Array && equal(found, wanted) : found === wanted;

/**
 * Reads `bytes` back as the verified runtime itself decodes them, and throws unless they are this trade, whole, and nothing else,
 * through the Staking proxy of `real` when one is given. `encodeCall` writes its bytes by hand: this is what holds each call,
 * before it is signed, to the runtime that will run it.
 */
export function confirmCall(metadata: Metadata, bytes: Uint8Array, call: TradeCall, real?: Uint8Array): void {
  const unread = new RuntimeMismatch(`the runtime does not read the bytes of ${call.method} as that call`);
  const inside = (value: Decoded | undefined, pallet: string, method: string): Decoded => {
    if (value === undefined || !isEnum(value) || value.name !== pallet || !isEnum(value.value) || value.value.name !== method) throw unread;
    return value.value.value;
  };
  let read: Decoded | undefined;
  try {
    read = decodeAll(metadata, metadata.extrinsic.call, bytes);
  } catch {
    throw unread;
  }
  if (real !== undefined) {
    const proxied = inside(read, "Proxy", "proxy");
    if (!isRecord(proxied) || Object.keys(proxied).join() !== "real,force_proxy_type,call") throw unread;
    const { real: account, force_proxy_type: type } = proxied;
    const forReal = account !== undefined && isEnum(account) && account.name === ADDRESS_ID.name && sameValue(account.value, real);
    const staking = type !== undefined && isEnum(type) && type.name === STAKING_PROXY.name && type.value === null;
    if (!forReal || !staking) throw unread;
    read = proxied.call;
  }
  const args = inside(read, "SubtensorModule", call.method);
  const wanted = argumentsOf(call);
  const named = isRecord(args) && Object.keys(args).join() === wanted.map(([name]) => name).join();
  if (!named || !wanted.every(([name, value]) => sameValue(args[name], value))) throw unread;
}

export interface SigningContext {
  specVersion: number;
  transactionVersion: number;
  genesisHash: Uint8Array;
  /** The block the transaction's lifetime starts at. */
  birth: { number: number; hash: Uint8Array };
  nonce: number;
}

/** Blocks a signed transaction stays valid for, about six minutes: past it, an unseen transaction can no longer land. */
export const ERA_PERIOD = 32;

/** A mortal era of ERA_PERIOD blocks born at `birth`. */
export function era(birth: number): Uint8Array {
  if (!Number.isSafeInteger(birth) || birth < 0) throw new RangeError("a block number is a whole number");
  const phase = birth % ERA_PERIOD;
  return u16((Math.log2(ERA_PERIOD) - 1) | (phase << 4));
}

/** The bytes EXTENSIONS add, in its order: to the transaction, and to the signed payload alone. */
export function extensionBytes(context: SigningContext): { extra: Uint8Array; implicit: Uint8Array } {
  const { specVersion, transactionVersion, genesisHash, birth, nonce } = context;
  if (genesisHash.length !== 32 || birth.hash.length !== 32) throw new RangeError("a block hash is 32 bytes");
  const noTip = compact(0);
  const noMetadataHash = u8(0);
  return {
    extra: concat(era(birth.number), compact(nonce), noTip, noMetadataHash),
    implicit: concat(u32(specVersion), u32(transactionVersion), genesisHash, birth.hash, noMetadataHash),
  };
}

export const SR25519_SIGNATURE = SR25519.index;
export const ACCOUNT_ADDRESS = ADDRESS_ID.index;
