/**
 * The only calls this package signs, pinned: their pallet and call indices, their arguments' names and layouts. A node's metadata
 * never decides the bytes signed; it can only disagree with a pin, and then nothing is signed until the package is updated.
 */
import { type Extension, type Metadata, palletNamed, shape, storageNamed, variantsOf } from "./metadata.ts";
import { bool, compact, concat, u8, u16, u32, u64 } from "./scale.ts";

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
      ["real", "MultiAddress"],
      ["force_proxy_type", "Option<ProxyType>"],
      ["call", "RuntimeCall"],
    ],
  },
} as const satisfies Record<string, Pin>;

/** `ProxyType::Staking`: stake, unstake, move and swap, never a transfer. */
const STAKING_PROXY = { name: "Staking", index: 8 } as const;
const ADDRESS_ID = { name: "Id", index: 0 } as const;
const SR25519 = { name: "Sr25519", index: 1 } as const;

/** What each transaction extension adds to the transaction (`extra`) and to the signed payload alone (`implicit`). */
const EXTENSIONS: Record<string, { extra: string; implicit: string }> = {
  CheckSpecVersion: { extra: "()", implicit: "u32" },
  CheckTxVersion: { extra: "()", implicit: "u32" },
  CheckGenesis: { extra: "()", implicit: ACCOUNT },
  CheckMortality: { extra: "Era", implicit: ACCOUNT },
  CheckNonce: { extra: "Compact<u32>", implicit: "()" },
  ChargeTransactionPayment: { extra: "Compact<u64>", implicit: "()" },
  CheckMetadataHash: { extra: "Mode", implicit: `Option<${ACCOUNT}>` },
};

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

export class RuntimeMismatch extends Error {
  override readonly name = "RuntimeMismatch";
  constructor(what: string) {
    super(`${what}. This runtime is not the one taoswap-signer was written for, so nothing is signed: update taoswap-signer.`);
  }
}

/** Throws unless the runtime describes every pinned call, extension, API and storage exactly as pinned. */
export function verifyPins(metadata: Metadata): void {
  const differs = (what: string, found: unknown, pinned: unknown) =>
    new RuntimeMismatch(`${what} is ${String(found)}, pinned as ${String(pinned)}`);
  for (const [name, pin] of Object.entries(PINS) as [string, Pin][]) {
    const pallet = palletNamed(metadata, pin.pallet);
    if (pallet.index !== pin.palletIndex) throw differs(`the index of pallet ${pin.pallet}`, pallet.index, pin.palletIndex);
    if (pallet.calls === undefined) throw new RuntimeMismatch(`pallet ${pin.pallet} has no calls`);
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
    const field = variant?.fields[0];
    return variant?.index === pin.index && (layout === undefined || (field !== undefined && shape(metadata, field.type) === layout));
  };
  if (!has(real?.type, ADDRESS_ID, ACCOUNT)) throw new RuntimeMismatch("MultiAddress::Id is not variant 0 holding an account");
  const some = forced === undefined ? undefined : variantsOf(metadata, forced.type).find((v) => v.name === "Some")?.fields[0];
  if (!has(some?.type, STAKING_PROXY)) throw new RuntimeMismatch(`ProxyType::Staking is not variant ${STAKING_PROXY.index}`);

  const { extrinsic } = metadata;
  if (extrinsic.version !== 4) throw differs("the transaction format", `version ${extrinsic.version}`, "version 4");
  if (!has(extrinsic.address, ADDRESS_ID, ACCOUNT)) throw new RuntimeMismatch("a transaction's sender is not a MultiAddress::Id");
  if (!has(extrinsic.signature, SR25519, "[u8;64]")) throw new RuntimeMismatch("MultiSignature::Sr25519 is not variant 1 holding 64 bytes");
  const seen = new Set<string>();
  for (const extension of extrinsic.extensions) {
    const pinned = EXTENSIONS[extension.identifier] ?? { extra: "()", implicit: "()" };
    const found = { extra: shape(metadata, extension.extra), implicit: shape(metadata, extension.implicit) };
    if (found.extra !== pinned.extra || found.implicit !== pinned.implicit)
      throw differs(
        `the transaction extension ${extension.identifier}`,
        `${found.extra} and ${found.implicit}`,
        `${pinned.extra} and ${pinned.implicit}`,
      );
    seen.add(extension.identifier);
  }
  for (const identifier of Object.keys(EXTENSIONS))
    if (!seen.has(identifier)) throw new RuntimeMismatch(`the runtime has no transaction extension ${identifier}`);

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

/** A subnet with a pool: root trades one for one and takes no price limit. */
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
  const phase = birth % ERA_PERIOD;
  return u16((Math.log2(ERA_PERIOD) - 1) | (phase << 4));
}

/** The two byte strings the extensions add, in the runtime's order: to the transaction, and to the signed payload alone. */
export function extensionBytes(extensions: readonly Extension[], context: SigningContext): { extra: Uint8Array; implicit: Uint8Array } {
  const none = new Uint8Array(0);
  const extra: Record<string, Uint8Array> = {
    CheckMortality: era(context.birth.number),
    CheckNonce: compact(context.nonce),
    ChargeTransactionPayment: compact(0),
    CheckMetadataHash: u8(0),
  };
  const implicit: Record<string, Uint8Array> = {
    CheckSpecVersion: u32(context.specVersion),
    CheckTxVersion: u32(context.transactionVersion),
    CheckGenesis: context.genesisHash,
    CheckMortality: context.birth.hash,
    CheckMetadataHash: u8(0),
  };
  return {
    extra: concat(...extensions.map((extension) => extra[extension.identifier] ?? none)),
    implicit: concat(...extensions.map((extension) => implicit[extension.identifier] ?? none)),
  };
}

export const SR25519_SIGNATURE = SR25519.index;
export const ACCOUNT_ADDRESS = ADDRESS_ID.index;
