/** The chain's hashes and its address format. */
import { blake2b } from "@noble/hashes/blake2.js";
import { concat } from "./scale.ts";

const MASK = (1n << 64n) - 1n;
const P1 = 11400714785074694791n;
const P2 = 14029467366897019727n;
const P3 = 1609587929392839161n;
const P4 = 9650029242287828579n;
const P5 = 2870177450012600261n;

const rotl = (value: bigint, bits: bigint) => ((value << bits) | (value >> (64n - bits))) & MASK;
const round = (acc: bigint, input: bigint) => (rotl((acc + input * P2) & MASK, 31n) * P1) & MASK;
const merge = (hash: bigint, value: bigint) => (((hash ^ round(0n, value)) * P1) & MASK) + P4;

function word(bytes: Uint8Array, at: number, length: number): bigint {
  let value = 0n;
  for (let i = length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[at + i] ?? 0);
  return value;
}

/** xxHash64, the hash under the chain's Twox storage hashers. */
export function xxh64(bytes: Uint8Array, seed: bigint): bigint {
  let at = 0;
  let hash: bigint;
  if (bytes.length >= 32) {
    let v1 = (seed + P1 + P2) & MASK;
    let v2 = (seed + P2) & MASK;
    let v3 = seed;
    let v4 = (seed - P1) & MASK;
    for (; at + 32 <= bytes.length; at += 32) {
      v1 = round(v1, word(bytes, at, 8));
      v2 = round(v2, word(bytes, at + 8, 8));
      v3 = round(v3, word(bytes, at + 16, 8));
      v4 = round(v4, word(bytes, at + 24, 8));
    }
    hash = (rotl(v1, 1n) + rotl(v2, 7n) + rotl(v3, 12n) + rotl(v4, 18n)) & MASK;
    for (const v of [v1, v2, v3, v4]) hash = merge(hash, v) & MASK;
  } else hash = (seed + P5) & MASK;
  hash = (hash + BigInt(bytes.length)) & MASK;
  for (; at + 8 <= bytes.length; at += 8) hash = (rotl(hash ^ round(0n, word(bytes, at, 8)), 27n) * P1 + P4) & MASK;
  if (at + 4 <= bytes.length) {
    hash = (rotl(hash ^ ((word(bytes, at, 4) * P1) & MASK), 23n) * P2 + P3) & MASK;
    at += 4;
  }
  for (; at < bytes.length; at++) hash = (rotl(hash ^ ((BigInt(bytes[at] ?? 0) * P5) & MASK), 11n) * P1) & MASK;
  hash = ((hash ^ (hash >> 33n)) * P2) & MASK;
  hash = ((hash ^ (hash >> 29n)) * P3) & MASK;
  return hash ^ (hash >> 32n);
}

function le64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) out[i] = Number((value >> BigInt(i * 8)) & 0xffn);
  return out;
}

export const twox64 = (bytes: Uint8Array) => le64(xxh64(bytes, 0n));
export const twox128 = (bytes: Uint8Array) => concat(le64(xxh64(bytes, 0n)), le64(xxh64(bytes, 1n)));
export const blake2b128 = (bytes: Uint8Array) => blake2b(bytes, { dkLen: 16 });
export const blake2b256 = (bytes: Uint8Array) => blake2b(bytes, { dkLen: 32 });

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Bittensor's SS58 prefix. */
export const SS58_PREFIX = 42;

const checksum = (payload: Uint8Array) => blake2b(concat(new TextEncoder().encode("SS58PRE"), payload), { dkLen: 64 }).subarray(0, 2);

/** A 32-byte account as its Bittensor address. */
export function encodeAddress(account: Uint8Array): string {
  if (account.length !== 32) throw new RangeError("an account is 32 bytes");
  const payload = concat(Uint8Array.of(SS58_PREFIX), account);
  const bytes = concat(payload, checksum(payload));
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let text = "";
  for (; value > 0n; value /= 58n) text = BASE58[Number(value % 58n)] + text;
  for (let i = 0; bytes[i] === 0; i++) text = `1${text}`;
  return text;
}

/** The 32-byte account of a Bittensor address: SS58 with prefix 42 and a valid checksum, refused otherwise with the reason. */
export function decodeAddress(address: string): Uint8Array {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(address) || address.length > 64) throw new RangeError(`${address} is not a Bittensor address`);
  let value = 0n;
  for (const char of address) value = value * 58n + BigInt(BASE58.indexOf(char));
  const bytes: number[] = [];
  for (; value > 0n; value /= 256n) bytes.unshift(Number(value % 256n));
  for (let i = 0; address[i] === "1"; i++) bytes.unshift(0);
  if (bytes.length !== 35) throw new RangeError(`${address} is not the address of a 32-byte account`);
  if (bytes[0] !== SS58_PREFIX) throw new RangeError(`${address} belongs to another network (SS58 prefix ${bytes[0]}), not Bittensor (42)`);
  const payload = Uint8Array.from(bytes.slice(0, 33));
  const sum = checksum(payload);
  if (sum[0] !== bytes[33] || sum[1] !== bytes[34]) throw new RangeError(`${address} fails its checksum: a character is wrong`);
  return payload.subarray(1);
}
