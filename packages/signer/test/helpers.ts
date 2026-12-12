import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Chain, NETWORKS } from "../src/chain.ts";
import { blake2b128, decodeAddress, twox64, twox128 } from "../src/hash.ts";
import { type Metadata, parseMetadata } from "../src/metadata.ts";
import { type Fetch, Rpc } from "../src/rpc.ts";
import { bool, compact, concat, fromHex, toHex, u8, u16, u32, u64 } from "../src/scale.ts";

/** Mainnet's `Metadata_metadata_at_version(15)` answer at spec 498, as the node served it. */
export const metadataAnswer = Uint8Array.from(gunzipSync(readFileSync(new URL("./fixtures/metadata-v15.bin.gz", import.meta.url))));
export const metadata: Metadata = parseMetadata(metadataAnswer);
export const SPEC_VERSION = 498;

/** A mainnet block's events, with polkadot.js's reading of each transaction's outcome. */
export interface FixtureBlock {
  number: number;
  hash: string;
  events: string;
  outcomes: {
    index: number;
    success: boolean;
    error?: string;
    events: { name: string; coldkey: string; hotkey: string; tao: string; alpha: string; netuid: number }[];
  }[];
}
export const fixtureBlocks = (
  JSON.parse(readFileSync(new URL("./fixtures/blocks.json", import.meta.url), "utf8")) as { blocks: FixtureBlock[] }
).blocks;

const homes: string[] = [];
process.on("exit", () => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
/** A signer's folder of its own, gone when the test file ends. */
export function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "taoswap-signer-"));
  homes.push(home);
  return home;
}

/** The public development phrase of Substrate, and its address: never a real wallet. */
export const DEV_PHRASE = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";
export const DEV_ADDRESS = "5DfhGyQdFobKM8NsWvEeAKk5EQQgYe9AydgJ7rMB6E1EqRzV";
/** Taoswap's validator, and Substrate's public development accounts Alice and Bob as another account and another validator. */
export const VALIDATOR = NETWORKS.finney.validator;
export const OTHER = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
export const SECOND_VALIDATOR = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";

const text = (value: string) => new TextEncoder().encode(value);
const prefix = (pallet: string, name: string) => concat(twox128(text(pallet)), twox128(text(name)));
export const accountKey = (address: string) => {
  const account = decodeAddress(address);
  return toHex(concat(prefix("System", "Account"), blake2b128(account), account));
};
export const proxiesKey = (address: string) => {
  const account = decodeAddress(address);
  return toHex(concat(prefix("Proxy", "Proxies"), twox64(account), account));
};
export const EVENTS_KEY = toHex(prefix("System", "Events"));

const DISPATCH_INFO = concat(compact(0), compact(0), u8(0), u8(0));
const MODULE_ERROR = 3;
const moduleError = (pallet: number, error: number) => concat(u8(MODULE_ERROR), u8(pallet), Uint8Array.of(error, 0, 0, 0));

/** Event records as the chain encodes them, for the transaction at `index` of a block. */
export const event = {
  record: (index: number, body: Uint8Array) => concat(u8(0), u32(index), body, compact(0)),
  success: () => concat(u8(0), u8(0), DISPATCH_INFO),
  failed: (pallet: number, error: number) => concat(u8(0), u8(1), moduleError(pallet, error), DISPATCH_INFO),
  stake: (name: "StakeAdded" | "StakeRemoved", coldkey: string, hotkey: string, tao: bigint, alpha: bigint, netuid: number) =>
    concat(
      u8(7),
      u8(name === "StakeAdded" ? 2 : 3),
      decodeAddress(coldkey),
      decodeAddress(hotkey),
      u64(tao),
      u64(alpha),
      u16(netuid),
      u64(0n),
    ),
  proxyOk: () => concat(u8(16), u8(0), u8(0)),
  proxyErr: (pallet: number, error: number) => concat(u8(16), u8(0), u8(1), moduleError(pallet, error)),
  list: (...records: Uint8Array[]) => concat(compact(records.length), ...records),
};

export const blockHash = (number: number) => `0x${number.toString(16).padStart(64, "0")}`;

interface Position {
  hotkey: string;
  netuid: number;
  stake: bigint;
}

/** `landed` answers the error for a transaction the node took all the same, as a node does for one it already holds. */
type Verdict = { error: { code: number; message: string; data?: string }; landed?: boolean } | { drop: true } | undefined;

/** A node answering the JSON-RPC methods the signer calls, from a state the test sets. */
export class FakeNode {
  readonly calls: { method: string; params: unknown[] }[] = [];
  genesis: string = NETWORKS.finney.genesisHash;
  specVersion = SPEC_VERSION;
  transactionVersion = 2;
  codeHash = `0x${"c0de".repeat(16)}`;
  /** The metadata answer, for a test to serve another runtime's. */
  metadataAnswer: Uint8Array = metadataAnswer;
  metadataRequests = 0;
  finalized = 1000;
  best = 1002;
  nonce = 5;
  readonly free = new Map<string, bigint>();
  /** TAO per alpha times 1e9, by netuid. */
  readonly prices = new Map<number, bigint>([[0, 1_000_000_000n]]);
  /** TAO in a subnet's pool, in rao: with one, a trade moves the price as a constant-product pool does; without, not at all. */
  readonly reserves = new Map<number, bigint>();
  readonly positions = new Map<string, Position[]>();
  readonly proxies = new Map<string, { delegate: string; type: number; delay: number }[]>();
  readonly blocks = new Map<number, { extrinsics: string[]; events: Uint8Array }>();
  readonly submitted: string[] = [];
  /** What the node says of a submitted transaction; undefined accepts it and `include` then puts it in a block. */
  verdict: (transaction: string) => Verdict = () => undefined;
  /** Blocks the chain gains at each runtime call, as a market that moves while a trade is priced. */
  pace = 0;
  /** Blocks the node names and does not hold, as one behind the others of its endpoint. */
  readonly unknown = new Set<string>();
  /** The events of an accepted transaction, at index 1 of the next block; undefined leaves it out of every block. */
  include: ((transaction: string) => Uint8Array[]) | undefined = () => [event.record(1, event.success())];

  readonly fetch: Fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    this.calls.push({ method, params });
    const answer = this.answer(method, params);
    const body = typeof answer === "object" && answer !== null && "rpcError" in answer ? { error: answer.rpcError } : { result: answer };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), { status: 200, headers: { "content-type": "application/json" } });
  };

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }

  private numberOf(hash: unknown): number {
    return Number.parseInt(String(hash).slice(2), 16);
  }

  private answer(method: string, params: unknown[]): unknown {
    switch (method) {
      case "chain_getBlockHash":
        if (params[0] === 0) return this.genesis;
        return Number(params[0] ?? this.best) <= this.best ? blockHash(Number(params[0] ?? this.best)) : null;
      case "state_getRuntimeVersion":
        return { specVersion: this.specVersion, transactionVersion: this.transactionVersion };
      case "state_getStorageHash":
        return params[0] === "0x3a636f6465" ? this.codeHash : null;
      case "chain_getFinalizedHead":
        return blockHash(this.finalized);
      case "chain_getHeader":
        return { number: `0x${(params[0] === undefined ? this.best : this.numberOf(params[0])).toString(16)}` };
      case "system_accountNextIndex":
        return this.nonce;
      case "chain_getBlock":
        return { block: { extrinsics: this.blocks.get(this.numberOf(params[0]))?.extrinsics ?? ["0x280402000b00"] } };
      case "author_submitExtrinsic": {
        const transaction = String(params[0]);
        this.submitted.push(transaction);
        const verdict = this.verdict(transaction);
        if (verdict && "error" in verdict && !verdict.landed) return { rpcError: verdict.error };
        const records = this.include?.(transaction);
        if (records) {
          this.best = Math.max(this.best, this.finalized + 2);
          this.blocks.set(this.finalized + 1, { extrinsics: ["0x280402000b00", transaction], events: event.list(...records) });
        }
        // The node took the transaction and its answer was lost on the way back.
        if (verdict && "drop" in verdict) throw new Error("socket hang up");
        if (verdict && "error" in verdict) return { rpcError: verdict.error };
        return "0x00";
      }
      case "state_getStorage":
        return this.storage(String(params[0]), params[1]);
      case "state_call":
        this.best += this.pace;
        if (this.unknown.has(String(params[2])))
          return { rpcError: { code: 4003, message: `Client error: UnknownBlock: State already discarded for ${params[2]}` } };
        return this.runtimeApi(String(params[0]), fromHex(String(params[1])));
      default:
        return { rpcError: { code: -32601, message: `Method not found: ${method}` } };
    }
  }

  private storage(key: string, at: unknown): string | null {
    if (key === EVENTS_KEY) return toHex(this.blocks.get(this.numberOf(at))?.events ?? event.list());
    for (const [address, free] of this.free)
      if (key === accountKey(address))
        return toHex(concat(u32(1), u32(0), u32(1), u32(0), u64(free), u64(0n), u64(0n), new Uint8Array(16)));
    for (const [address, grants] of this.proxies)
      if (key === proxiesKey(address))
        return toHex(
          concat(
            compact(grants.length),
            ...grants.map((grant) => concat(decodeAddress(grant.delegate), u8(grant.type), u32(grant.delay))),
            u64(93n),
          ),
        );
    return null;
  }

  private runtimeApi(name: string, args: Uint8Array): unknown {
    const netuid = (args[0] ?? 0) | ((args[1] ?? 0) << 8);
    const paid = args.length >= 10 ? BigInt(`0x${Buffer.from(args.subarray(2, 10)).reverse().toString("hex")}`) : 0n;
    const price = this.prices.get(netuid) ?? 0n;
    const net = (paid * 9995n) / 10_000n;
    const simulation = (tao: bigint, alpha: bigint) => toHex(concat(u64(tao), u64(alpha), u64(0n), u64(0n), u64(0n), u64(0n)));
    const taoReserve = this.reserves.get(netuid);
    const alphaReserve = taoReserve === undefined || price === 0n ? undefined : (taoReserve * 1_000_000_000n) / price;
    switch (name) {
      case "Metadata_metadata_at_version":
        this.metadataRequests++;
        return toHex(this.metadataAnswer);
      case "SwapRuntimeApi_current_alpha_price":
        return toHex(u64(price));
      case "SwapRuntimeApi_sim_swap_tao_for_alpha":
        return price === 0n
          ? { rpcError: { code: 4003, message: "Client error", data: "no pool" } }
          : simulation(
              net,
              taoReserve !== undefined && alphaReserve !== undefined
                ? (alphaReserve * net) / (taoReserve + net)
                : (net * 1_000_000_000n) / price,
            );
      case "SwapRuntimeApi_sim_swap_alpha_for_tao":
        return price === 0n
          ? { rpcError: { code: 4003, message: "Client error", data: "no pool" } }
          : simulation(
              taoReserve !== undefined && alphaReserve !== undefined
                ? (taoReserve * net) / (alphaReserve + net)
                : (net * price) / 1_000_000_000n,
              net,
            );
      case "StakeInfoRuntimeApi_get_stake_info_for_coldkey": {
        const coldkey = Uint8Array.from(args);
        const held = [...this.positions].find(([address]) => toHex(decodeAddress(address)) === toHex(coldkey))?.[1] ?? [];
        return toHex(
          concat(
            compact(held.length),
            ...held.map((p) =>
              concat(
                decodeAddress(p.hotkey),
                coldkey,
                compact(p.netuid),
                compact(p.stake),
                compact(0),
                compact(0),
                compact(0),
                compact(0),
                bool(true),
              ),
            ),
          ),
        );
      }
      default:
        return { rpcError: { code: 4003, message: "Client error", data: `no runtime api ${name}` } };
    }
  }

  chain(): Chain {
    return new Chain("finney", new Rpc("https://node.test", { fetch: this.fetch, spacingMs: 0, sleep: async () => {} }));
  }
}

/** A signed transaction of the version 4 format, taken apart. */
export function takeApart(transaction: string): { signer: Uint8Array; signature: Uint8Array; rest: Uint8Array } {
  const bytes = fromHex(transaction);
  // A compact length of one, two or four bytes, by its low two bits.
  const prefixLength = [1, 2, 4][(bytes[0] ?? 0) & 3] ?? 4;
  const body = bytes.subarray(prefixLength);
  if (toHex(compact(body.length)) !== toHex(bytes.subarray(0, prefixLength))) throw new Error("the length prefix is not the body's length");
  if (body[0] !== 0x84 || body[1] !== 0 || body[34] !== 1) throw new Error("not a version 4 transaction signed with sr25519 by an account");
  return { signer: body.subarray(2, 34), signature: body.subarray(35, 99), rest: body.subarray(99) };
}
