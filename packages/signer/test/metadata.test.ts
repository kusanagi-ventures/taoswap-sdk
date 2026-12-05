import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Chain } from "../src/chain.ts";
import {
  decodeAll,
  type Enum,
  type Metadata,
  moduleErrorName,
  palletNamed,
  parseMetadata,
  shape,
  storageNamed,
  variantsOf,
} from "../src/metadata.ts";
import { RuntimeMismatch, verifyPins } from "../src/pins.ts";
import { Rpc } from "../src/rpc.ts";
import { concat, u8 } from "../src/scale.ts";
import { blockHash, event, FakeNode, fixtureBlocks, metadata, metadataAnswer, OTHER, VALIDATOR } from "./helpers.ts";

/** A copy of the metadata to break, the original left whole. */
const copy = (): Metadata => structuredClone(metadata);

describe("runtime metadata", () => {
  it("reads mainnet's V15 whole: its types, pallets, extensions and runtime APIs", () => {
    assert.ok(metadata.types.length > 500);
    assert.deepEqual(
      ["System", "Balances", "SubtensorModule", "Proxy"].map((name) => palletNamed(metadata, name).index),
      [0, 5, 7, 16],
    );
    assert.deepEqual(
      metadata.extrinsic.extensions.map((extension) => extension.identifier),
      [
        "CheckNonZeroSender",
        "CheckSpecVersion",
        "CheckTxVersion",
        "CheckGenesis",
        "CheckMortality",
        "CheckNonce",
        "CheckWeight",
        "ChargeTransactionPayment",
        "SudoTransactionExtension",
        "CheckShieldedTxValidity",
        "SubtensorTransactionExtension",
        "DrandPriority",
        "CheckMetadataHash",
      ],
    );
    assert.equal(metadata.extrinsic.version, 4);
    assert.ok(metadata.apis.has("SwapRuntimeApi_current_alpha_price"));
    assert.throws(() => parseMetadata(Uint8Array.of(0)), /serves no metadata V15/);
    assert.throws(() => parseMetadata(metadataAnswer.subarray(0, 5000)), RangeError);
  });

  it("names a type's layout through its wrappers", () => {
    const account = storageNamed(metadata, "System", "Account");
    assert.equal(shape(metadata, account.key ?? -1), "[u8;32]");
    assert.equal(
      shape(metadata, account.value),
      "{nonce:u32,consumers:u32,providers:u32,sufficients:u32,data:{free:u64,reserved:u64,frozen:u64,flags:u128}}",
    );
    assert.equal(shape(metadata, metadata.apis.get("SwapRuntimeApi_current_alpha_price")?.output ?? -1), "u64");
    assert.equal(moduleErrorName(metadata, 7, 84), "SubtensorModule.SlippageTooHigh");
    assert.equal(moduleErrorName(metadata, 200, 1), "pallet 200, error 1");
  });

  it("decodes values by the runtime's own types, and refuses bytes that do not fit them", () => {
    const events = storageNamed(metadata, "System", "Events");
    const records = decodeAll(metadata, events.value, event.list(event.record(3, event.failed(7, 84))));
    assert.ok(Array.isArray(records) && records.length === 1);
    const [record] = records as { phase: Enum; event: Enum }[];
    assert.ok(record);
    assert.deepEqual([record.phase.name, record.phase.value], ["ApplyExtrinsic", 3]);
    assert.equal(record.event.name, "System");
    assert.equal((record.event.value as Enum).name, "ExtrinsicFailed");
    assert.throws(
      () => decodeAll(metadata, events.value, concat(event.list(event.record(1, event.success())), u8(0))),
      /left after the value/,
    );
    assert.throws(() => decodeAll(metadata, events.value, event.list(event.record(1, Uint8Array.of(0, 250)))), /has no variant 250/);
    assert.equal(
      decodeAll(metadata, storageNamed(metadata, "System", "Account").value, storageNamed(metadata, "System", "Account").fallback) !== null,
      true,
    );
  });
});

describe("pins", () => {
  it("hold on mainnet's runtime", () => {
    verifyPins(metadata);
  });

  it("refuse a runtime that moved a pinned call, renamed or retyped an argument, or lost the call", () => {
    const calls = (broken: Metadata) => variantsOf(broken, palletNamed(broken, "SubtensorModule").calls ?? -1);
    const call = (broken: Metadata, name: string) => {
      const found = calls(broken).find((variant) => variant.name === name);
      assert.ok(found, name);
      return found;
    };
    const moved = copy();
    call(moved, "add_stake_limit").index = 89;
    assert.throws(
      () => verifyPins(moved),
      /the index of SubtensorModule\.add_stake_limit is 89, pinned as 88.*nothing is signed: update taoswap-signer/,
    );

    const renamed = copy();
    const [, , third] = call(renamed, "remove_stake_limit").fields;
    assert.ok(third);
    third.name = "amount";
    assert.throws(() => verifyPins(renamed), RuntimeMismatch);

    const retyped = copy();
    const [, netuid, , amount] = call(retyped, "swap_stake_limit").fields;
    assert.ok(netuid && amount);
    amount.type = netuid.type;
    assert.throws(() => verifyPins(retyped), /SubtensorModule\.swap_stake_limit is \(.*alpha_amount:u16/);

    const lost = copy();
    call(lost, "remove_stake_full_limit").name = "remove_stake_full";
    assert.throws(() => verifyPins(lost), /the runtime has no SubtensorModule\.remove_stake_full_limit/);

    const shifted = copy();
    palletNamed(shifted, "Proxy").index = 17;
    assert.throws(() => verifyPins(shifted), /the index of pallet Proxy is 17, pinned as 16/);
  });

  it("refuse a runtime whose Staking proxy, signature or extensions are not the pinned ones", () => {
    const proxyType = (broken: Metadata) => {
      const proxy = variantsOf(broken, palletNamed(broken, "Proxy").calls ?? -1).find((variant) => variant.name === "proxy");
      const some = variantsOf(broken, proxy?.fields[1]?.type ?? -1).find((variant) => variant.name === "Some");
      return variantsOf(broken, some?.fields[0]?.type ?? -1);
    };
    const renumbered = copy();
    const staking = proxyType(renumbered).find((variant) => variant.name === "Staking");
    const transfer = proxyType(renumbered).find((variant) => variant.name === "Transfer");
    assert.ok(staking && transfer);
    [staking.index, transfer.index] = [transfer.index, staking.index];
    assert.throws(() => verifyPins(renumbered), /ProxyType::Staking is not variant 8/);

    const reordered = copy();
    reordered.extrinsic.extensions.reverse();
    verifyPins(reordered);

    const added = copy();
    const nonce = added.extrinsic.extensions.find((extension) => extension.identifier === "CheckNonce");
    assert.ok(nonce);
    added.extrinsic.extensions.push({ identifier: "ChargeAssetFee", extra: nonce.extra, implicit: nonce.implicit });
    assert.throws(() => verifyPins(added), /the transaction extension ChargeAssetFee is Compact<u32> and \(\), pinned as \(\) and \(\)/);

    const dropped = copy();
    dropped.extrinsic.extensions = dropped.extrinsic.extensions.filter((extension) => extension.identifier !== "CheckGenesis");
    assert.throws(() => verifyPins(dropped), /the runtime has no transaction extension CheckGenesis/);

    const version5 = copy();
    version5.extrinsic.version = 5;
    assert.throws(() => verifyPins(version5), /the transaction format is version 5, pinned as version 4/);

    const noApi = copy();
    noApi.apis.delete("SwapRuntimeApi_current_alpha_price");
    assert.throws(() => verifyPins(noApi), /the runtime has no SwapRuntimeApi_current_alpha_price/);

    const rekeyed = copy();
    storageNamed(rekeyed, "Proxy", "Proxies").hashers = ["Blake2_128Concat"];
    assert.throws(() => verifyPins(rekeyed), /the key of Proxy\.Proxies/);
  });
});

describe("a block's events", () => {
  it("read every transaction of a mainnet block as polkadot.js does", async () => {
    const [block] = fixtureBlocks;
    assert.ok(block && block.outcomes.length > 3);
    const node = new FakeNode();
    const chain = new Chain(
      "finney",
      new Rpc("https://node.test", {
        spacingMs: 0,
        fetch: async (url, init) => {
          const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
          if (method === "state_getStorage" && params[1] === block.hash)
            return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: block.events }), {
              headers: { "content-type": "application/json" },
            });
          return node.fetch(url, init);
        },
      }),
    );
    let staked = 0;
    for (const expected of block.outcomes) {
      const outcome = await chain.outcome({ block: block.number, blockHash: block.hash, index: expected.index });
      assert.equal(outcome.success, expected.success, `transaction ${expected.index}`);
      assert.ok(outcome.success);
      assert.deepEqual(
        outcome.events.map((e) => ({ ...e, tao: e.tao.toString(), alpha: e.alpha.toString() })),
        expected.events,
      );
      staked += outcome.events.length;
    }
    assert.ok(staked >= 2, "the block holds a StakeAdded and a StakeRemoved");
    await assert.rejects(
      chain.outcome({ block: block.number, blockHash: block.hash, index: 250 }),
      /do not say whether the transaction succeeded/,
    );
  });

  it("read a failed call's error by name, and a proxy's inner failure under an outer success", async () => {
    const node = new FakeNode();
    node.blocks.set(1001, {
      extrinsics: [],
      events: event.list(
        event.record(0, event.success()),
        event.record(1, event.failed(7, 84)),
        event.record(2, event.proxyErr(16, 2)),
        event.record(2, event.success()),
        event.record(3, event.proxyOk()),
        event.record(3, event.stake("StakeAdded", OTHER, VALIDATOR, 5n, 7n, 64)),
        event.record(3, event.success()),
      ),
    });
    const chain = node.chain();
    const at = (index: number) => chain.outcome({ block: 1001, blockHash: blockHash(1001), index });
    assert.deepEqual(await at(1), {
      success: false,
      block: 1001,
      blockHash: blockHash(1001),
      index: 1,
      error: "SubtensorModule.SlippageTooHigh",
    });
    const proxied = await at(2);
    assert.deepEqual([proxied.success, !proxied.success && proxied.error], [false, "Proxy.NotProxy"]);
    const staked = await at(3);
    assert.ok(staked.success);
    assert.deepEqual(staked.events, [{ name: "StakeAdded", coldkey: OTHER, hotkey: VALIDATOR, tao: 5n, alpha: 7n, netuid: 64 }]);
    assert.equal(node.count("state_getStorage"), 1, "one read of a block's events serves each of its transactions");
  });
});
