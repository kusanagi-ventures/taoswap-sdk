import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { NETWORKS } from "../src/chain.ts";
import { isPhrase, keypairFromPhrase } from "../src/keys.ts";
import {
  appendJournal,
  createWallet,
  defaultPolicy,
  type JournalEntry,
  loadPolicy,
  openWallet,
  policyFile,
  Refused,
  readJournal,
  recoveryPhrase,
  signerHome,
  spentLastDay,
  walletAddress,
  writeDefaultPolicy,
} from "../src/store.ts";
import { VERSION } from "../src/version.ts";
import { DEV_ADDRESS, DEV_PHRASE, OTHER, tempHome } from "./helpers.ts";

const posix = process.platform !== "win32";

describe("the wallet file", () => {
  it("is created once, readable by its owner alone, and never replaced", () => {
    const home = tempHome();
    assert.equal(walletAddress(home), undefined);
    const { address, path } = createWallet(home, undefined);
    assert.equal(walletAddress(home), address);
    if (posix) {
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(home).mode & 0o077, 0);
    }
    const before = readFileSync(path, "utf8");
    assert.throws(() => createWallet(home, undefined), /A wallet already exists at .*: it is never replaced\./);
    assert.equal(readFileSync(path, "utf8"), before);
    const phrase = recoveryPhrase(home, undefined);
    assert.ok(isPhrase(phrase));
    assert.equal(keypairFromPhrase(phrase).address, address);
    assert.equal(openWallet(home, undefined).address, address);
  });

  it("is sealed under a password when one is given, and opens with that password alone", () => {
    const home = tempHome();
    const { address, path } = createWallet(home, "correct horse");
    const stored = readFileSync(path, "utf8");
    assert.doesNotMatch(stored, /"phrase"/);
    assert.equal(walletAddress(home), address, "the address reads without the password");
    assert.equal(openWallet(home, "correct horse").address, address);
    assert.doesNotMatch(stored, new RegExp(recoveryPhrase(home, "correct horse").split(" ").slice(0, 3).join(" ")));
    assert.throws(() => openWallet(home, "wrong"), /TAOSWAP_SIGNER_PASSWORD does not open the wallet file/);
    assert.throws(() => openWallet(home, undefined), /The wallet file is sealed: set TAOSWAP_SIGNER_PASSWORD/);
    const sealedIn = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as { sealed: { salt: string; iv: string } }).sealed;
    const [one, other] = [sealedIn(path), sealedIn(createWallet(tempHome(), "correct horse").path)];
    assert.ok(one.salt !== other.salt && one.iv !== other.iv, "each seal draws its own salt and nonce");
  });

  it("never quotes its content in an error, a file that no longer parses included", () => {
    const home = tempHome();
    const { path, address } = createWallet(home, undefined);
    // A quote lost before the phrase: the parser's own message would quote the words around the fault.
    writeFileSync(path, `{"version":1,"address":"${address}","created_at":"x","phrase": ${DEV_PHRASE}"}`, { mode: 0o600 });
    for (const read of [() => walletAddress(home), () => openWallet(home, undefined), () => recoveryPhrase(home, undefined)])
      assert.throws(read, (caught: unknown) => {
        assert.ok(caught instanceof Refused);
        assert.match(caught.message, /wallet\.json is not valid JSON, and its content is not shown/);
        for (const word of DEV_PHRASE.split(" ")) assert.ok(!caught.message.includes(word), word);
        return true;
      });
    assert.throws(
      () => keypairFromPhrase(`${DEV_PHRASE.split(" ").slice(0, 11).join(" ")} zzzzzz`),
      (caught: unknown) => caught instanceof Error && caught.message === "not a valid recovery phrase",
    );
  });

  it("is refused when other accounts can read it, when its phrase is not its address's, and when there is none", { skip: !posix }, () => {
    const home = tempHome();
    assert.throws(() => openWallet(home, undefined), /No wallet yet: call create_wallet first\./);
    const { path } = createWallet(home, undefined);
    chmodSync(path, 0o644);
    assert.throws(() => openWallet(home, undefined), /readable by other accounts of this machine: run chmod 600/);
    chmodSync(path, 0o600);
    const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...file, address: DEV_ADDRESS }), { mode: 0o600 });
    assert.throws(() => openWallet(home, undefined), /names another address than its phrase gives/);
    writeFileSync(path, JSON.stringify({ ...file, phrase: "not a phrase" }), { mode: 0o600 });
    assert.throws(() => openWallet(home, undefined), /holds no valid recovery phrase/);
  });

  it("lives in TAOSWAP_SIGNER_HOME, an absolute path, or under the user's .config", () => {
    assert.equal(signerHome({ TAOSWAP_SIGNER_HOME: "/somewhere/else" }), "/somewhere/else");
    assert.match(signerHome({}), /\.config[/\\]taoswap-signer$/);
    assert.throws(
      () => signerHome({ TAOSWAP_SIGNER_HOME: "wallets/mine" }),
      /TAOSWAP_SIGNER_HOME must be an absolute path: got wallets\/mine/,
    );
  });

  it("sits in a folder no other account of the machine can write", { skip: !posix }, () => {
    const home = tempHome();
    createWallet(home, undefined);
    writeDefaultPolicy(home, "finney");
    writeFileSync(join(home, "journal-finney.jsonl"), "", { mode: 0o600 });
    chmodSync(home, 0o770);
    assert.throws(() => loadPolicy(home, "finney"), /can be written by other accounts of this machine: run chmod go-w on it\./);
    assert.throws(() => readJournal(home, "finney"), Refused);
    chmodSync(home, 0o700);
    chmodSync(policyFile(home, "finney"), 0o666);
    assert.throws(() => loadPolicy(home, "finney"), /policy-finney\.json can be written by other accounts/);
  });

  it("sits in a folder no other account of the machine owns", { skip: !posix || process.getuid?.() === 0 }, (t) => {
    const home = tempHome();
    writeDefaultPolicy(home, "finney");
    writeFileSync(join(home, "journal-finney.jsonl"), "", { mode: 0o600 });
    t.mock.method(process as Required<NodeJS.Process>, "getuid", () => 12_345);
    for (const read of [loadPolicy, readJournal])
      assert.throws(
        () => read(home, "finney"),
        /belongs to another account of this machine, user \d+, and this server runs as user 12345: run chown 12345 on it/,
      );
  });
});

describe("the policy file", () => {
  it("is written with small caps and Taoswap's validator with the wallet, then read as the user left it", () => {
    const home = tempHome();
    assert.equal(writeDefaultPolicy(home, "finney"), true);
    const policy = loadPolicy(home, "finney");
    assert.deepEqual(policy, {
      max_tao_per_trade: 1,
      max_tao_per_day: 5,
      max_tolerance_percent: 1,
      netuids: null,
      validators: [NETWORKS.finney.validator],
      acts_for: null,
    });
    assert.deepEqual(defaultPolicy("testnet").validators, [NETWORKS.testnet.validator]);
    const path = policyFile(home, "finney");
    if (posix) assert.equal(statSync(path).mode & 0o777, 0o600);
    writeFileSync(path, JSON.stringify({ ...policy, max_tao_per_trade: 0.25, netuids: [0, 64], acts_for: OTHER }));
    assert.deepEqual(loadPolicy(home, "finney"), { ...policy, max_tao_per_trade: 0.25, netuids: [0, 64], acts_for: OTHER });
    assert.notEqual(policyFile(home, "testnet"), path, "each network has its own limits");
    assert.equal(writeDefaultPolicy(home, "finney"), false, "a file already there is never replaced");
    assert.equal(loadPolicy(home, "finney").max_tao_per_trade, 0.25);
  });

  it("stops every trade when it is missing, and is never written again at a trade", () => {
    const home = tempHome();
    writeDefaultPolicy(home, "finney");
    rmSync(policyFile(home, "finney"));
    for (const network of ["finney", "testnet"] as const)
      assert.throws(
        () => loadPolicy(home, network),
        (caught: unknown) =>
          caught instanceof Refused &&
          caught.message.includes(`policy-${network}.json is missing, and nothing is signed without it`) &&
          caught.message.includes(
            `npx -y taoswap-signer@${VERSION} policy${network === "testnet" ? " --network testnet" : ""} in their own terminal`,
          ),
      );
    assert.equal(existsSync(policyFile(home, "finney")), false);
  });

  it("refuses every trade while it does not read whole", () => {
    const home = tempHome();
    writeDefaultPolicy(home, "finney");
    const good = loadPolicy(home, "finney");
    const path = policyFile(home, "finney");
    const broken: [unknown, RegExp][] = [
      ["{ not json", /is not valid JSON/],
      [JSON.stringify([good]), /the policy is not a JSON object/],
      [JSON.stringify({ ...good, max_tao: 5 }), /unknown setting max_tao/],
      [JSON.stringify({ ...good, max_tao_per_day: undefined }), /missing setting max_tao_per_day/],
      [JSON.stringify({ ...good, max_tao_per_trade: "1" }), /max_tao_per_trade must be an amount of TAO/],
      [JSON.stringify({ ...good, max_tao_per_day: -1 }), /max_tao_per_day must be an amount of TAO/],
      [JSON.stringify({ ...good, max_tolerance_percent: 80 }), /max_tolerance_percent must be from 0\.01 to 50/],
      [JSON.stringify({ ...good, netuids: [1.5] }), /netuids must be null or a list of netuids/],
      [JSON.stringify({ ...good, validators: [`${OTHER.slice(0, -1)}x`] }), /validators: .*fails its checksum/],
      [JSON.stringify({ ...good, validators: "all" }), /validators must be a list/],
      [JSON.stringify({ ...good, validators: [[OTHER]] }), /validators: not an address/],
      [JSON.stringify({ ...good, acts_for: "5F" }), /acts_for: /],
    ];
    for (const [content, reason] of broken) {
      writeFileSync(path, String(content));
      assert.throws(() => loadPolicy(home, "finney"), reason, String(content));
      assert.throws(() => loadPolicy(home, "finney"), Refused);
      assert.throws(() => loadPolicy(home, "finney"), /Nothing is signed until the file is fixed\./);
    }
  });
});

describe("the journal", () => {
  const entry = (hash: string, status: JournalEntry["status"], time: string, tao: bigint): JournalEntry => ({
    time,
    hash,
    status,
    kind: "stake",
    sell: "tao",
    buy: 64,
    amount: tao.toString(),
    tao_value: tao.toString(),
    account: OTHER,
    method: "add_stake_limit",
    birth: 1000,
    transaction: "0x00",
  });

  it("keeps each trade in its latest state, and adds up what the last 24 hours sent, whatever became of it", () => {
    const home = tempHome();
    assert.deepEqual(readJournal(home, "finney"), []);
    const now = new Date("2026-12-05T12:00:00Z");
    appendJournal(home, "finney", entry("0xa", "submitted", "2026-12-05T11:00:00Z", 300n));
    appendJournal(home, "finney", entry("0xb", "submitted", "2026-12-05T11:30:00Z", 50n));
    appendJournal(home, "finney", entry("0xa", "included", "2026-12-05T11:00:00Z", 300n));
    appendJournal(home, "finney", entry("0xc", "refused", "2026-12-05T11:40:00Z", 1000n));
    appendJournal(home, "finney", entry("0xd", "failed", "2026-12-05T11:41:00Z", 1000n));
    appendJournal(home, "finney", entry("0xe", "expired", "2026-12-05T11:42:00Z", 1000n));
    appendJournal(home, "finney", entry("0xf", "included", "2026-12-04T11:59:59Z", 7000n));
    appendJournal(home, "testnet", entry("0x1", "included", "2026-12-05T11:50:00Z", 9000n));
    const journal = readJournal(home, "finney");
    assert.deepEqual(
      journal.map((e) => [e.hash, e.status]),
      [
        ["0xa", "included"],
        ["0xb", "submitted"],
        ["0xc", "refused"],
        ["0xd", "failed"],
        ["0xe", "expired"],
        ["0xf", "included"],
      ],
    );
    assert.equal(spentLastDay(journal, now), 3350n, "only the node says that a trade was refused, failed or expired");
  });

  it("refuses to be read with a line that is not a trade, since the daily cap counts on it", () => {
    const good = entry("0xa", "included", "2026-12-05T11:00:00Z", 1n);
    const broken = [
      "{ broken",
      JSON.stringify({ ...good, time: "yesterday" }),
      JSON.stringify({ ...good, tao_value: "1e9" }),
      JSON.stringify({ ...good, status: "done" }),
      JSON.stringify({ ...good, hash: undefined }),
      "null",
    ];
    for (const line of broken) {
      const home = tempHome();
      appendJournal(home, "finney", good);
      if (posix) assert.equal(statSync(join(home, "journal-finney.jsonl")).mode & 0o777, 0o600);
      writeFileSync(join(home, "journal-finney.jsonl"), `${line}\n`, { flag: "a" });
      assert.throws(
        () => readJournal(home, "finney"),
        /holds a line that is not a trade\. Nothing is signed until the file is fixed/,
        line,
      );
    }
  });
});
