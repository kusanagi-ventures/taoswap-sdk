/** SCALE, the chain's byte encoding: the few shapes this package writes, and a reader that refuses to run past its bytes. */

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function toHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

export function fromHex(hex: string): Uint8Array {
  const digits = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (digits.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(digits)) throw new RangeError("not hexadecimal bytes");
  return Uint8Array.from(Buffer.from(digits, "hex"));
}

export function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function unsigned(value: bigint | number, bytes: number): Uint8Array {
  let rest = BigInt(value);
  if (rest < 0n || rest >= 1n << BigInt(bytes * 8)) throw new RangeError(`${value} does not fit ${bytes * 8} bits`);
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

export const u8 = (value: number) => unsigned(value, 1);
export const u16 = (value: number) => unsigned(value, 2);
export const u32 = (value: number) => unsigned(value, 4);
export const u64 = (value: bigint) => unsigned(value, 8);
export const bool = (value: boolean) => Uint8Array.of(value ? 1 : 0);

export function compact(value: bigint | number): Uint8Array {
  const n = BigInt(value);
  if (n < 0n) throw new RangeError("a compact integer is not negative");
  if (n < 1n << 6n) return unsigned(n << 2n, 1);
  if (n < 1n << 14n) return unsigned((n << 2n) | 1n, 2);
  if (n < 1n << 30n) return unsigned((n << 2n) | 2n, 4);
  let length = 4;
  while (n >= 1n << BigInt(length * 8)) length++;
  if (length > 67) throw new RangeError("a compact integer holds 536 bits at most");
  return concat(Uint8Array.of(((length - 4) << 2) | 3), unsigned(n, length));
}

export class Reader {
  private at = 0;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get offset(): number {
    return this.at;
  }

  get done(): boolean {
    return this.at === this.bytes.length;
  }

  take(length: number): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || this.at + length > this.bytes.length) throw new RangeError("the bytes end too early");
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  uint(bytes: number): bigint {
    let value = 0n;
    const raw = this.take(bytes);
    for (let i = bytes - 1; i >= 0; i--) value = (value << 8n) | BigInt(raw[i] ?? 0);
    return value;
  }

  u8(): number {
    return Number(this.uint(1));
  }

  u32(): number {
    return Number(this.uint(4));
  }

  compact(): bigint {
    const first = this.u8();
    const mode = first & 3;
    if (mode === 0) return BigInt(first >> 2);
    if (mode === 1) return ((this.uint(1) << 8n) | BigInt(first)) >> 2n;
    if (mode === 2) return ((this.uint(3) << 8n) | BigInt(first)) >> 2n;
    return this.uint((first >> 2) + 4);
  }

  /** A compact length, refused when the bytes left could not hold that many items. */
  length(): number {
    const length = this.compact();
    if (length > BigInt(this.bytes.length - this.at)) throw new RangeError("a length runs past the bytes");
    return Number(length);
  }

  text(): string {
    return new TextDecoder("utf-8", { fatal: true }).decode(this.take(this.length()));
  }

  end(): void {
    if (!this.done) throw new RangeError("bytes are left after the value");
  }
}
