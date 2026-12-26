import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { verify } from "@scure/sr25519";
import { blake2b128, blake2b256, decodeAddress, encodeAddress, twox64, twox128 } from "../src/hash.ts";
import { isPhrase, keypairFromPhrase, newPhrase } from "../src/keys.ts";
import { compact, concat, fromHex, Reader, toHex, u16, u32, u64 } from "../src/scale.ts";
import { toRao } from "../src/trade.ts";
import { DEV_ADDRESS, DEV_PHRASE } from "./helpers.ts";

const text = (value: string) => new TextEncoder().encode(value);
const DEV_ACCOUNT = "0x46ebddef8cd9bb167dc30878d7113b7e168e6f0646beffd77d69d39bad76b47a";

describe("SCALE", () => {
  it("writes compact integers in their four modes, and reads them back", () => {
    const vectors: [bigint, string][] = [
      [0n, "0x00"],
      [1n, "0x04"],
      [63n, "0xfc"],
      [64n, "0x0101"],
      [16383n, "0xfdff"],
      [16384n, "0x02000100"],
      [1073741823n, "0xfeffffff"],
      [1073741824n, "0x0300000040"],
      [2n ** 64n - 1n, "0x13ffffffffffffffff"],
    ];
    for (const [value, hex] of vectors) {
      assert.equal(toHex(compact(value)), hex, String(value));
      const read = new Reader(fromHex(hex));
      assert.equal(read.compact(), value);
      read.end();
    }
    assert.throws(() => compact(-1), RangeError);
  });

  it("writes little-endian integers within their range alone", () => {
    assert.equal(toHex(concat(u16(613), u32(499), u64(1_500_000_000n))), "0x6502f3010000002f685900000000");
    assert.throws(() => u16(65536), RangeError);
    assert.throws(() => u64(2n ** 64n), RangeError);
    assert.throws(() => u64(-1n), RangeError);
  });

  it("refuses to read past its bytes, a length the bytes cannot hold, and bytes left over", () => {
    assert.throws(() => new Reader(fromHex("0x0102")).take(3), /end too early/);
    assert.throws(() => new Reader(fromHex("0x1c00")).length(), /runs past the bytes/);
    assert.throws(() => new Reader(fromHex("0x00ff")).end(), /left after the value/);
    assert.throws(() => fromHex("0xabc"), /not hexadecimal/);
  });
});

describe("hashes and addresses", () => {
  it("hash as the chain does, on vectors computed by polkadot.js", () => {
    assert.equal(toHex(twox128(text(""))), "0x99e9d85137db46ef4bbea33613baafd5");
    assert.equal(toHex(twox64(text("abc"))), "0x990977adf52cbc44");
    assert.equal(
      toHex(twox128(text("0123456789abcdefghijklmnopqrstuvwxyzABCD"))),
      "0x0bb506c141e03c1be263a60459633bde",
      "more than 32 bytes",
    );
    assert.equal(toHex(twox64(fromHex(DEV_ACCOUNT))), "0x504d8899f6c69245", "exactly 32 bytes");
    assert.equal(toHex(blake2b128(fromHex(DEV_ACCOUNT))), "0x61f241703cdf949d6c16a7da8ed0c217");
    assert.equal(toHex(blake2b256(fromHex(DEV_ACCOUNT))), "0xbbeb502559223ffc799159e813f2da5ab83aa1c5cb124ee8bdfc442475f140a5");
    assert.equal(
      toHex(concat(twox128(text("System")), twox128(text("Account")))),
      "0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9",
      "the well-known prefix of System.Account",
    );
    assert.equal(
      toHex(concat(twox128(text("Proxy")), twox128(text("Proxies")))),
      "0x1809d78346727a0ef58c0fa03bafa3231d885dcfb277f185f2d8e62a5f290c85",
    );
  });

  it("write and read Bittensor addresses, refusing a typo, another network and another length", () => {
    assert.equal(encodeAddress(fromHex(DEV_ACCOUNT)), DEV_ADDRESS);
    assert.equal(toHex(decodeAddress(DEV_ADDRESS)), DEV_ACCOUNT);
    assert.throws(() => decodeAddress(`${DEV_ADDRESS.slice(0, -1)}W`), /fails its checksum/);
    assert.throws(() => decodeAddress("15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5"), /another network \(SS58 prefix 0\)/);
    assert.throws(() => decodeAddress(DEV_ADDRESS.slice(0, -3)), /not the address of a 32-byte account/);
    assert.throws(() => decodeAddress("0x1234"), /not a Bittensor address/);
    assert.throws(() => encodeAddress(new Uint8Array(31)), RangeError);
  });
});

describe("the rules every package shares", () => {
  const rules = JSON.parse(readFileSync(new URL("../../../test/rules.json", import.meta.url), "utf8"));

  it("refuse each address for its reason", () => {
    const said = { checksum: /fails its checksum/, network: /another network/, letter: /not a Bittensor address/, length: /./ };
    for (const { address, problem } of rules.addresses) {
      if (problem === null) assert.equal(encodeAddress(decodeAddress(address)), address);
      else assert.throws(() => decodeAddress(address), said[problem as keyof typeof said], address);
    }
  });

  it("read each amount as the same rao, and refuse the same ones", () => {
    for (const { text, rao } of rules.amounts) {
      if (rao === null) assert.throws(() => toRao(text), /amount must be/, JSON.stringify(text));
      else assert.equal(toRao(text).toString(), rao, text);
    }
  });
});

describe("the accounts every Taoswap product derives", () => {
  const { vectors } = JSON.parse(readFileSync(new URL("./fixtures/ss58_derivation_vectors.json", import.meta.url), "utf8"));

  it("write each account as the same address, a wallet's first one from its phrase", () => {
    const derived = vectors.filter((vector: { kind: string }) => vector.kind === "derivation");
    assert.ok(derived.some((vector: { path: string }) => vector.path === ""));
    for (const { mnemonic, path, public_key, address } of derived) {
      assert.equal(encodeAddress(fromHex(`0x${public_key}`)), address);
      if (path === "") assert.equal(keypairFromPhrase(mnemonic).address, address);
    }
  });

  it("refuse what is no Bittensor address", () => {
    for (const { kind, input, note } of vectors) if (kind === "invalid") assert.throws(() => decodeAddress(input), Error, note);
  });
});

describe("keys", () => {
  it("derive from a phrase the account every Bittensor wallet derives, so the phrase restores it anywhere", () => {
    assert.equal(keypairFromPhrase(DEV_PHRASE).address, DEV_ADDRESS);
  });

  it("derive the same account as polkadot.js from a 24-word phrase", () => {
    assert.equal(keypairFromPhrase(`${"abandon ".repeat(23)}art`).address, "5EPCUjPxiHAcNooYipQFWr9NmmXJKpNG5RhcntXwbtUySrgH");
  });

  it("make a new 24-word phrase each time, and sign what the key's own public half verifies", () => {
    const [first, second] = [newPhrase(), newPhrase()];
    assert.notEqual(first, second);
    assert.equal(first.split(" ").length, 24);
    assert.ok(isPhrase(first));
    assert.equal(isPhrase(`${DEV_PHRASE} walk`), false);
    assert.equal(isPhrase(DEV_PHRASE.replace("walk", "fit")), false, "a wrong checksum word");
    const pair = keypairFromPhrase(first);
    const message = text("a message");
    const signature = pair.sign(message);
    assert.equal(signature.length, 64);
    assert.ok(verify(message, signature, pair.publicKey));
    assert.equal(verify(text("another message"), signature, pair.publicKey), false);
  });
});
