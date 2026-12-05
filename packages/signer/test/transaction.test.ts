import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verify } from "@scure/sr25519";
import { signTransaction } from "../src/extrinsic.ts";
import { blake2b256, decodeAddress } from "../src/hash.ts";
import { keypairFromPhrase } from "../src/keys.ts";
import { ERA_PERIOD, encodeCall, era, extensionBytes, type SigningContext, throughStakingProxy } from "../src/pins.ts";
import { concat, fromHex, toHex } from "../src/scale.ts";
import { DEV_PHRASE, metadata, OTHER, takeApart } from "./helpers.ts";

const hotkey = decodeAddress("5Ckdcm5X2EMe8q3V5EH3A6bhNpUEd8ZM61dwfxECjuJLfMUV");
const HOTKEY = "1e738b33dfbd68eaba7db3f03fe942cfa4e32b728e52c26743b16dbca15af464";
const STAKE = `0x0758${HOTKEY}0100002f68590000000015cd5b070000000000`;

describe("pinned calls", () => {
  it("encode as polkadot.js encodes them for the live runtime", () => {
    assert.equal(toHex(encodeCall({ method: "add_stake_limit", hotkey, netuid: 1, amount: 1_500_000_000n, limit: 123_456_789n })), STAKE);
    assert.equal(
      toHex(encodeCall({ method: "remove_stake_limit", hotkey, netuid: 64, amount: 2n ** 40n, limit: 5n })),
      `0x0759${HOTKEY}40000000000000010000050000000000000000`,
    );
    assert.equal(
      toHex(encodeCall({ method: "remove_stake_full_limit", hotkey, netuid: 3, limit: 99n })),
      `0x0767${HOTKEY}0300016300000000000000`,
    );
    assert.equal(
      toHex(encodeCall({ method: "swap_stake_limit", hotkey, origin: 1, destination: 2, amount: 7_000_000_000n, limit: 900_000_000n })),
      `0x075a${HOTKEY}0100020000863ba10100000000e9a4350000000000`,
    );
    assert.equal(toHex(encodeCall({ method: "add_stake", hotkey, netuid: 0, amount: 10n ** 9n })), `0x0702${HOTKEY}000000ca9a3b00000000`);
    assert.equal(
      toHex(encodeCall({ method: "remove_stake", hotkey, netuid: 0, amount: 10n ** 9n })),
      `0x0703${HOTKEY}000000ca9a3b00000000`,
    );
  });

  it("wrap a call in Proxy.proxy forced through the Staking type", () => {
    assert.equal(
      toHex(throughStakingProxy(decodeAddress(OTHER), fromHex(STAKE))),
      `0x100000d43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d0108${STAKE.slice(2)}`,
    );
  });

  it("never encode a limit of 0, a call without a limit outside root, a zero amount or allow_partial", () => {
    assert.throws(
      () => encodeCall({ method: "add_stake_limit", hotkey, netuid: 1, amount: 1n, limit: 0n }),
      /the price limit must be above 0/,
    );
    assert.throws(() => encodeCall({ method: "remove_stake_full_limit", hotkey, netuid: 1, limit: 0n }), /the price limit must be above 0/);
    assert.throws(() => encodeCall({ method: "add_stake", hotkey, netuid: 1, amount: 1n }), /signed for root alone/);
    assert.throws(() => encodeCall({ method: "remove_stake", hotkey, netuid: 64, amount: 1n }), /signed for root alone/);
    assert.throws(
      () => encodeCall({ method: "add_stake_limit", hotkey, netuid: 0, amount: 1n, limit: 1n }),
      /needs a subnet from 1 to 65535/,
    );
    assert.throws(
      () => encodeCall({ method: "swap_stake_limit", hotkey, origin: 5, destination: 5, amount: 1n, limit: 1n }),
      /two different subnets/,
    );
    assert.throws(
      () => encodeCall({ method: "swap_stake_limit", hotkey, origin: 0, destination: 5, amount: 1n, limit: 1n }),
      /needs a subnet/,
    );
    assert.throws(
      () => encodeCall({ method: "remove_stake_limit", hotkey, netuid: 1, amount: 0n, limit: 1n }),
      /the amount must be above 0/,
    );
    assert.throws(
      () => encodeCall({ method: "add_stake_limit", hotkey: hotkey.subarray(1), netuid: 1, amount: 1n, limit: 1n }),
      /32 bytes/,
    );
    for (const method of ["add_stake_limit", "remove_stake_limit"] as const)
      assert.equal(encodeCall({ method, hotkey, netuid: 1, amount: 1n, limit: 1n }).at(-1), 0, "allow_partial is off");
  });
});

describe("a signed transaction", () => {
  // The testnet transaction polkadot.js decoded and the node validated, at runtime 499.
  const context: SigningContext = {
    specVersion: 499,
    transactionVersion: 2,
    genesisHash: fromHex("0x8f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd978263105"),
    birth: { number: 8593722, hash: fromHex("0x7c7e12ea949892c1cbdb8d2f066c8cb923aa0ca19330366d177858c8df1dee4b") },
    nonce: 76,
  };
  const PAYLOAD = `${STAKE}a40131010000f3010000020000008f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd9782631057c7e12ea949892c1cbdb8d2f066c8cb923aa0ca19330366d177858c8df1dee4b00`;
  const { extensions } = metadata.extrinsic;
  const signer = keypairFromPhrase(DEV_PHRASE);

  it("covers the call, the era, the nonce, the runtime versions, the genesis and the birth block, as polkadot.js lays them out", () => {
    const { extra, implicit } = extensionBytes(extensions, context);
    assert.equal(toHex(concat(fromHex(STAKE), extra, implicit)), PAYLOAD);
    assert.equal(toHex(era(8593722)), "0xa401", "a mortal era of 32 blocks at phase 26");
    assert.equal(8593722 % ERA_PERIOD, 26);
  });

  it("carries the signer, a signature the signer's key verifies, then the extra bytes and the call", () => {
    const signed = signTransaction(extensions, fromHex(STAKE), signer, context);
    const { signer: account, signature, rest } = takeApart(toHex(signed.bytes));
    assert.deepEqual(account, signer.publicKey);
    assert.ok(verify(fromHex(PAYLOAD), signature, signer.publicKey));
    assert.equal(toHex(rest), `0xa40131010000${STAKE.slice(2)}`);
    assert.equal(signed.hash, toHex(blake2b256(signed.bytes)));
    const other = signTransaction(extensions, fromHex(STAKE), signer, { ...context, nonce: 77 });
    assert.equal(
      verify(fromHex(PAYLOAD), takeApart(toHex(other.bytes)).signature, signer.publicKey),
      false,
      "another nonce is another signature",
    );
  });

  it("signs the hash of a payload longer than 256 bytes, and the payload itself up to 256", () => {
    const long = concat(fromHex(STAKE), new Uint8Array(300));
    const signed = signTransaction(extensions, long, signer, context);
    const { extra, implicit } = extensionBytes(extensions, context);
    assert.ok(verify(blake2b256(concat(long, extra, implicit)), takeApart(toHex(signed.bytes)).signature, signer.publicKey));
    const rest = extra.length + implicit.length;
    for (const length of [256, 257]) {
      const call = new Uint8Array(length - rest);
      const payload = concat(call, extra, implicit);
      assert.equal(payload.length, length);
      const { signature } = takeApart(toHex(signTransaction(extensions, call, signer, context).bytes));
      assert.equal(verify(payload, signature, signer.publicKey), length === 256, `${length} bytes signed as they are`);
      assert.equal(verify(blake2b256(payload), signature, signer.publicKey), length === 257, `${length} bytes signed by their hash`);
    }
  });

  it("signs nothing for a block number or a block hash that is not one", () => {
    for (const birth of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])
      assert.throws(() => era(birth), /a block number is a whole number/);
    const short = { ...context, birth: { number: 8593722, hash: context.birth.hash.subarray(0, 31) } };
    assert.throws(() => signTransaction(extensions, fromHex(STAKE), signer, short), /a block hash is 32 bytes/);
    assert.throws(
      () => signTransaction(extensions, fromHex(STAKE), signer, { ...context, genesisHash: new Uint8Array(0) }),
      /a block hash is 32 bytes/,
    );
  });
});
