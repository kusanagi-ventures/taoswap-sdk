/**
 * The runtime's own description of itself (metadata V15): what this package checks its pinned calls against before it signs, and
 * what it decodes storage values, runtime API answers and events with.
 */
import { Reader } from "./scale.ts";

export interface Field {
  name: string | undefined;
  type: number;
}

export interface Variant {
  name: string;
  index: number;
  fields: Field[];
}

export type TypeDef =
  | { kind: "composite"; fields: Field[] }
  | { kind: "variant"; variants: Variant[] }
  | { kind: "sequence"; type: number }
  | { kind: "array"; length: number; type: number }
  | { kind: "tuple"; types: number[] }
  | { kind: "primitive"; name: Primitive }
  | { kind: "compact"; type: number }
  | { kind: "bits" };

export interface TypeInfo {
  path: string[];
  def: TypeDef;
}

const PRIMITIVES = ["bool", "char", "str", "u8", "u16", "u32", "u64", "u128", "u256", "i8", "i16", "i32", "i64", "i128", "i256"] as const;
export type Primitive = (typeof PRIMITIVES)[number];

const HASHERS = ["Blake2_128", "Blake2_256", "Blake2_128Concat", "Twox128", "Twox256", "Twox64Concat", "Identity"] as const;
export type Hasher = (typeof HASHERS)[number];

export interface StorageEntry {
  name: string;
  hashers: Hasher[];
  /** The key's type, undefined for a plain value. */
  key: number | undefined;
  value: number;
  /** The encoded value the chain reads when nothing is stored. */
  fallback: Uint8Array;
}

export interface Constant {
  name: string;
  type: number;
  value: Uint8Array;
}

export interface Pallet {
  name: string;
  index: number;
  storage: StorageEntry[];
  calls: number | undefined;
  events: number | undefined;
  constants: Constant[];
  errors: number | undefined;
}

export interface Extension {
  identifier: string;
  /** What the transaction carries for it. */
  extra: number;
  /** What the signature covers without the transaction carrying it. */
  implicit: number;
}

export interface ApiMethod {
  name: string;
  inputs: Field[];
  output: number;
}

export interface Metadata {
  types: TypeInfo[];
  pallets: Pallet[];
  extrinsic: { version: number; address: number; call: number; signature: number; extensions: Extension[] };
  apis: Map<string, ApiMethod>;
}

const META_MAGIC = 0x6174656d;

function typeId(read: Reader): number {
  return Number(read.compact());
}

function list<T>(read: Reader, item: () => T): T[] {
  return Array.from({ length: read.length() }, item);
}

function option<T>(read: Reader, item: () => T): T | undefined {
  const flag = read.u8();
  if (flag > 1) throw new RangeError("not an Option");
  return flag === 1 ? item() : undefined;
}

function field(read: Reader): Field {
  const name = option(read, () => read.text());
  const type = typeId(read);
  option(read, () => read.text());
  list(read, () => read.text());
  return { name, type };
}

function typeDef(read: Reader): TypeDef {
  const kind = read.u8();
  switch (kind) {
    case 0:
      return { kind: "composite", fields: list(read, () => field(read)) };
    case 1:
      return {
        kind: "variant",
        variants: list(read, () => {
          const name = read.text();
          const fields = list(read, () => field(read));
          const index = read.u8();
          list(read, () => read.text());
          return { name, index, fields };
        }),
      };
    case 2:
      return { kind: "sequence", type: typeId(read) };
    case 3: {
      const length = read.u32();
      return { kind: "array", length, type: typeId(read) };
    }
    case 4:
      return { kind: "tuple", types: list(read, () => typeId(read)) };
    case 5: {
      const name = PRIMITIVES[read.u8()];
      if (!name) throw new RangeError("an unknown primitive type");
      return { kind: "primitive", name };
    }
    case 6:
      return { kind: "compact", type: typeId(read) };
    case 7:
      typeId(read);
      typeId(read);
      return { kind: "bits" };
    default:
      throw new RangeError(`an unknown kind of type (${kind})`);
  }
}

function storageEntry(read: Reader): StorageEntry {
  const name = read.text();
  read.u8();
  const kind = read.u8();
  if (kind > 1) throw new RangeError("an unknown kind of storage entry");
  const plain = kind === 0;
  let hashers: Hasher[] = [];
  let key: number | undefined;
  if (!plain) {
    hashers = list(read, () => {
      const hasher = HASHERS[read.u8()];
      if (!hasher) throw new RangeError("an unknown storage hasher");
      return hasher;
    });
    key = typeId(read);
  }
  const value = typeId(read);
  const fallback = Uint8Array.from(read.take(read.length()));
  list(read, () => read.text());
  return { name, hashers, key, value, fallback };
}

/** Reads `Metadata_metadata_at_version(15)`'s answer: an Option of the opaque metadata bytes. */
export function parseMetadata(answer: Uint8Array): Metadata {
  const outer = new Reader(answer);
  if (outer.u8() !== 1) throw new Error("the node serves no metadata V15");
  const read = new Reader(outer.take(outer.length()));
  outer.end();
  if (read.u32() !== META_MAGIC) throw new Error("not runtime metadata");
  const version = read.u8();
  if (version !== 15) throw new Error(`runtime metadata V${version}, where V15 was asked`);

  const types: TypeInfo[] = [];
  const count = read.length();
  for (let i = 0; i < count; i++) {
    if (typeId(read) !== i) throw new RangeError("the type registry is not in order");
    const path = list(read, () => read.text());
    list(read, () => {
      read.text();
      option(read, () => typeId(read));
    });
    const def = typeDef(read);
    list(read, () => read.text());
    types.push({ path, def });
  }

  const pallets = list(read, (): Pallet => {
    const name = read.text();
    const storage =
      option(read, () => {
        read.text();
        return list(read, () => storageEntry(read));
      }) ?? [];
    const calls = option(read, () => typeId(read));
    const events = option(read, () => typeId(read));
    const constants = list(read, (): Constant => {
      const constant = { name: read.text(), type: typeId(read), value: Uint8Array.from(read.take(read.length())) };
      list(read, () => read.text());
      return constant;
    });
    const errors = option(read, () => typeId(read));
    const index = read.u8();
    list(read, () => read.text());
    return { name, index, storage, calls, events, constants, errors };
  });

  const extrinsic = {
    version: read.u8(),
    address: typeId(read),
    call: typeId(read),
    signature: typeId(read),
    extra: typeId(read),
    extensions: list(read, (): Extension => ({ identifier: read.text(), extra: typeId(read), implicit: typeId(read) })),
  };
  typeId(read);

  const apis = new Map<string, ApiMethod>();
  list(read, () => {
    const api = read.text();
    list(read, () => {
      const name = read.text();
      const inputs = list(read, (): Field => ({ name: read.text(), type: typeId(read) }));
      const output = typeId(read);
      list(read, () => read.text());
      apis.set(`${api}_${name}`, { name, inputs, output });
    });
    list(read, () => read.text());
  });
  // The outer enums and the custom map are read through to the end, so that bytes cut short or bytes left over are refused.
  for (let i = 0; i < 3; i++) typeId(read);
  list(read, () => {
    read.text();
    typeId(read);
    read.take(read.length());
  });
  read.end();
  return { types, pallets, extrinsic, apis };
}

function typeOf(metadata: Metadata, id: number): TypeInfo {
  const type = metadata.types[id];
  if (!type) throw new RangeError(`the runtime has no type ${id}`);
  return type;
}

/** Steps one reading of a type or a value may take: a node's metadata could otherwise describe a type that never ends. */
interface Budget {
  left: number;
}

function spend(budget: Budget): void {
  if (budget.left-- <= 0) throw new RangeError("a type is too large to read");
}

/** `Option` as the chain defines it: None at 0 holding nothing, Some at 1 holding one value. */
function optionValue(path: string[], variants: Variant[]): Field | undefined {
  const [none, some] = variants;
  const standard =
    path.length === 1 &&
    path[0] === "Option" &&
    variants.length === 2 &&
    none?.name === "None" &&
    none.index === 0 &&
    none.fields.length === 0;
  return standard && some?.name === "Some" && some.index === 1 && some.fields.length === 1 ? some.fields[0] : undefined;
}

/**
 * A type's layout as text, wrappers of one field read through: `u64` for TaoBalance, `[u8;32]` for an account, `Option<u64>`. An
 * enum reads as `enum:` and its name, which no other layout can spell, since its variants are checked where they matter.
 */
export function shape(metadata: Metadata, id: number, depth = 0, budget: Budget = { left: 10_000 }): string {
  if (depth > 12) return "...";
  spend(budget);
  const { path, def } = typeOf(metadata, id);
  const inner = (type: number) => shape(metadata, type, depth + 1, budget);
  const fields = (list: Field[]) =>
    list.length === 0
      ? "()"
      : list.length === 1 && list[0]
        ? inner(list[0].type)
        : list.every((f) => f.name !== undefined)
          ? `{${list.map((f) => `${f.name}:${inner(f.type)}`).join(",")}}`
          : `(${list.map((f) => inner(f.type)).join(",")})`;
  switch (def.kind) {
    case "primitive":
      return def.name;
    case "composite":
      return fields(def.fields);
    case "tuple":
      return def.types.length === 0 ? "()" : `(${def.types.map(inner).join(",")})`;
    case "array":
      return `[${inner(def.type)};${def.length}]`;
    case "sequence":
      return `Vec<${inner(def.type)}>`;
    case "compact":
      return `Compact<${inner(def.type)}>`;
    case "bits":
      return "BitVec";
    case "variant": {
      const some = optionValue(path, def.variants);
      return some ? `Option<${inner(some.type)}>` : `enum:${path.at(-1) ?? ""}`;
    }
  }
}

/** An enum's variants, wrappers of one field read through, as `shape` reads them. */
export function variantsOf(metadata: Metadata, id: number): Variant[] {
  let { def } = typeOf(metadata, id);
  for (let depth = 0; depth < 12 && def.kind === "composite" && def.fields.length === 1 && def.fields[0]; depth++)
    def = typeOf(metadata, def.fields[0].type).def;
  if (def.kind !== "variant") throw new RangeError(`type ${id} is not an enum`);
  return def.variants;
}

/** An enum's value: the variant's name, and what it holds. */
export class Enum {
  readonly name: string;
  readonly value: Decoded;
  constructor(name: string, value: Decoded) {
    this.name = name;
    this.value = value;
  }
}

/**
 * A decoded value: numbers up to 32 bits, bigint above, bytes for `Vec<u8>` and `[u8; n]`, null for a unit and for `None`, an object
 * for named fields, an array for a list or unnamed fields, and `Enum` for an enum.
 */
export type Decoded = null | boolean | number | bigint | string | Uint8Array | Decoded[] | { [field: string]: Decoded } | Enum;

const WIDTH: Record<Exclude<Primitive, "bool" | "char" | "str">, number> = {
  u8: 1,
  u16: 2,
  u32: 4,
  u64: 8,
  u128: 16,
  u256: 32,
  i8: 1,
  i16: 2,
  i32: 4,
  i64: 8,
  i128: 16,
  i256: 32,
};

function integer(read: Reader, name: Exclude<Primitive, "bool" | "char" | "str">): number | bigint {
  const bytes = WIDTH[name];
  let value = read.uint(bytes);
  if (name.startsWith("i") && value >= 1n << BigInt(bytes * 8 - 1)) value -= 1n << BigInt(bytes * 8);
  return bytes <= 4 ? Number(value) : value;
}

function isByte(metadata: Metadata, id: number): boolean {
  const { def } = typeOf(metadata, id);
  return def.kind === "primitive" && def.name === "u8";
}

/** Whether a compact's type is at most 32 bits wide, wrappers of one field read through: a number then, a bigint otherwise. */
function isSmall(metadata: Metadata, id: number, depth = 0): boolean {
  const { def } = typeOf(metadata, id);
  if (def.kind === "primitive") return def.name === "u8" || def.name === "u16" || def.name === "u32";
  if (def.kind === "composite" && def.fields.length === 1 && def.fields[0] && depth < 8)
    return isSmall(metadata, def.fields[0].type, depth + 1);
  return false;
}

/** Decodes one value of type `id`, as far as `read` goes: a type the reader cannot follow throws, it never guesses. */
export function decode(metadata: Metadata, id: number, read: Reader, depth = 0, budget: Budget = { left: 2_000_000 }): Decoded {
  if (depth > 64) throw new RangeError("a type nests too deep");
  spend(budget);
  const { path, def } = typeOf(metadata, id);
  const inner = (type: number) => decode(metadata, type, read, depth + 1, budget);
  const fields = (list: Field[]): Decoded => {
    if (list.length === 0) return null;
    if (list.length === 1 && list[0]) return inner(list[0].type);
    if (list.every((f) => f.name !== undefined)) return Object.fromEntries(list.map((f) => [f.name as string, inner(f.type)]));
    return list.map((f) => inner(f.type));
  };
  switch (def.kind) {
    case "primitive":
      if (def.name === "bool") {
        const flag = read.u8();
        if (flag > 1) throw new RangeError("not a bool");
        return flag === 1;
      }
      if (def.name === "str") return read.text();
      if (def.name === "char") return read.u32();
      return integer(read, def.name);
    case "composite":
      return fields(def.fields);
    case "tuple":
      return def.types.length === 0 ? null : def.types.map(inner);
    case "array":
      return isByte(metadata, def.type)
        ? Uint8Array.from(read.take(def.length))
        : Array.from({ length: def.length }, () => inner(def.type));
    case "sequence": {
      const length = read.length();
      return isByte(metadata, def.type) ? Uint8Array.from(read.take(length)) : Array.from({ length }, () => inner(def.type));
    }
    case "compact": {
      const value = read.compact();
      return isSmall(metadata, def.type) ? Number(value) : value;
    }
    case "bits": {
      const bits = read.compact();
      return Uint8Array.from(read.take(Number((bits + 7n) / 8n)));
    }
    case "variant": {
      const index = read.u8();
      const variant = def.variants.find((v) => v.index === index);
      if (!variant) throw new RangeError(`an enum has no variant ${index}`);
      if (optionValue(path, def.variants)) return variant.name === "None" ? null : fields(variant.fields);
      return new Enum(variant.name, fields(variant.fields));
    }
  }
}

/** Decodes `bytes` as one whole value of type `id`. */
export function decodeAll(metadata: Metadata, id: number, bytes: Uint8Array): Decoded {
  const read = new Reader(bytes);
  const value = decode(metadata, id, read);
  read.end();
  return value;
}

export function isEnum(value: Decoded): value is Enum {
  return value instanceof Enum;
}

export function palletNamed(metadata: Metadata, name: string): Pallet {
  const pallet = metadata.pallets.find((p) => p.name === name);
  if (!pallet) throw new Error(`the runtime has no ${name} pallet`);
  return pallet;
}

export function storageNamed(metadata: Metadata, pallet: string, name: string): StorageEntry {
  const entry = palletNamed(metadata, pallet).storage.find((s) => s.name === name);
  if (!entry) throw new Error(`the runtime has no ${pallet}.${name} storage`);
  return entry;
}

export function constantNamed(metadata: Metadata, pallet: string, name: string): Constant {
  const constant = palletNamed(metadata, pallet).constants.find((c) => c.name === name);
  if (!constant) throw new Error(`the runtime has no ${pallet}.${name} constant`);
  return constant;
}

/** A module error's name, `SubtensorModule.SlippageTooHigh`, from the pallet's index and the error's first byte. */
export function moduleErrorName(metadata: Metadata, palletIndex: number, error: number): string {
  const pallet = metadata.pallets.find((p) => p.index === palletIndex);
  if (!pallet) return `pallet ${palletIndex}, error ${error}`;
  const variant = pallet.errors === undefined ? undefined : variantsOf(metadata, pallet.errors).find((v) => v.index === error);
  return `${pallet.name}.${variant?.name ?? `error ${error}`}`;
}
