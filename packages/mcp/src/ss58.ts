import { createHash } from "node:crypto";

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BITTENSOR_PREFIX = 42;

/**
 * Why `address` is no Bittensor account, or undefined when it is one: SS58 with prefix 42, or with any under `anyNetwork`, a 32-byte
 * account and a blake2b checksum.
 */
export function addressProblem(address: string, anyNetwork = false): string | undefined {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(address)) return "is not base58";
  if (address.length > 64) return "is not the SS58 address of a 32-byte account";
  let value = 0n;
  for (const char of address) value = value * 58n + BigInt(BASE58.indexOf(char));
  const bytes: number[] = [];
  for (; value > 0n; value /= 256n) bytes.unshift(Number(value % 256n));
  for (let i = 0; address[i] === "1"; i++) bytes.unshift(0);
  // A prefix from 64 up takes two bytes.
  if (bytes.length !== 35 && !(anyNetwork && bytes.length === 36)) return "is not the SS58 address of a 32-byte account";
  if (!anyNetwork && bytes[0] !== BITTENSOR_PREFIX) return `belongs to another network (SS58 prefix ${bytes[0]}), not Bittensor (42)`;
  const checksum = createHash("blake2b512")
    .update("SS58PRE")
    .update(Uint8Array.from(bytes.slice(0, -2)))
    .digest();
  if (checksum[0] !== bytes.at(-2) || checksum[1] !== bytes.at(-1)) return "fails its checksum: a character is wrong";
  return undefined;
}

/** Why `value` is no address, as said to who gave it, or undefined. It never repeats the value: a phrase or a key can be given by mistake. */
export function wrongAddress(value: string, anyNetwork = false): string | undefined {
  const problem = value === "" ? "is empty" : addressProblem(value, anyNetwork);
  return problem && `must be ${anyNetwork ? "an" : "a Bittensor"} SS58 address, and this one ${problem}`;
}
