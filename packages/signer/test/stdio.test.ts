import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { VERSION } from "../src/server.ts";
import { tempHome } from "./helpers.ts";
import { launch } from "./launch.ts";

describe("the taoswap-signer command", () => {
  it("serves its three tools over stdio, and creates the wallet in TAOSWAP_SIGNER_HOME without printing its phrase", async () => {
    const home = tempHome();
    const server = launch(["--network", "testnet"], { TAOSWAP_SIGNER_HOME: home });
    const init = await server.open();
    assert.deepEqual([init.serverInfo.name, init.serverInfo.version], ["taoswap-signer", VERSION]);
    const list = await server.request("tools/list", {});
    assert.deepEqual(
      ((list.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name),
      ["create_wallet", "get_wallet", "execute_trade"],
    );
    const created = await server.request("tools/call", { name: "create_wallet", arguments: {} });
    const out = created.result?.structuredContent as { address: string; network: string; policy_file: string };
    assert.equal(out.network, "Bittensor testnet");
    assert.equal(out.policy_file, join(home, "policy-testnet.json"));
    assert.ok(existsSync(join(home, "wallet.json")) && existsSync(out.policy_file));
    const phrase = (JSON.parse(readFileSync(join(home, "wallet.json"), "utf8")) as { phrase: string }).phrase;
    assert.equal(await server.close(), 0);
    assert.ok(!server.stdout().includes(phrase) && !server.stderr().includes(phrase));
    assert.equal(server.stderr(), "");

    const where = launch(["where", "--network", "testnet"], { TAOSWAP_SIGNER_HOME: home });
    assert.equal(await where.exited(), 0);
    assert.match(
      where.stdout(),
      new RegExp(
        `^wallet   ${out.address}\nphrase   in clear in wallet\\.json\nfolder   ${home}\npolicy   .*policy-testnet\\.json \\(Bittensor testnet\\)\n$`,
      ),
    );

    const policy = (args: string[]) => launch(["policy", ...args], { TAOSWAP_SIGNER_HOME: home });
    const kept = policy(["--network", "testnet"]);
    assert.equal(await kept.exited(), 0);
    assert.equal(kept.stdout(), `already there, left as it is: ${out.policy_file}\n`);
    rmSync(out.policy_file);
    const written = policy(["--network", "testnet"]);
    assert.equal(await written.exited(), 0);
    assert.equal(written.stdout(), `written with the default limits: ${out.policy_file}\n`);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(out.policy_file, "utf8")) as object).slice(0, 2), [
      "max_tao_per_trade",
      "max_tao_per_day",
    ]);
  });

  it("prints the recovery phrase to a terminal alone, never to a pipe an agent could read", async () => {
    const home = tempHome();
    const server = launch([], { TAOSWAP_SIGNER_HOME: home });
    await server.open();
    await server.request("tools/call", { name: "create_wallet", arguments: {} });
    await server.close();
    const phrase = (JSON.parse(readFileSync(join(home, "wallet.json"), "utf8")) as { phrase: string }).phrase;
    const backup = launch(["backup"], { TAOSWAP_SIGNER_HOME: home });
    assert.equal(await backup.exited(), 2);
    assert.match(backup.stderr(), /backup prints the recovery phrase to a terminal alone: run it yourself, in your own terminal\./);
    assert.ok(!backup.stdout().includes(phrase) && !backup.stderr().includes(phrase));
  });

  it("stops on a network it does not know, a node address it will not use, and has no HTTP mode", async () => {
    const cases: [string[], Record<string, string>, RegExp][] = [
      [["--network", "polkadot"], {}, /--network must be finney or testnet: got polkadot/],
      [[], { TAOSWAP_SIGNER_NETWORK: "local" }, /--network must be finney or testnet: got local/],
      [["--rpc", "http://node.example"], {}, /--rpc must be an https URL, or http on this machine/],
      [["--rpc", "wss://node.example"], {}, /--rpc must be an https URL/],
      [["--rpc", ""], { TAOSWAP_SIGNER_RPC: "https://node.example" }, /--rpc must be an https URL/],
      [["--rpc", "https://user:hunter2@node.example"], {}, /--rpc must not carry a user name or a password/],
      [["--network", ""], { TAOSWAP_SIGNER_NETWORK: "testnet" }, /--network must be finney or testnet: got nothing/],
      [["where"], { TAOSWAP_SIGNER_HOME: "wallets/mine" }, /TAOSWAP_SIGNER_HOME must be an absolute path/],
      [["--http"], {}, /Unknown option '--http'.*: see --help/],
      [["where", "backup"], {}, /one command at most, got where backup: see --help/],
      [["sign"], {}, /unknown command sign/],
    ];
    for (const [args, env, message] of cases) {
      const server = launch(args, { TAOSWAP_SIGNER_HOME: tempHome(), ...env });
      assert.equal(await server.exited(), 2, args.join(" "));
      assert.match(server.stderr(), message);
      assert.equal(server.stdout(), "", "nothing but MCP frames ever goes to stdout in server mode");
      assert.ok(!server.stderr().includes("hunter2"));
    }
    const help = launch(["--help"], { TAOSWAP_SIGNER_HOME: tempHome() });
    assert.equal(await help.exited(), 0);
    assert.match(help.stdout(), /It serves stdio alone: there is no HTTP mode\./);
    assert.ok(help.stdout().includes(`npx -y taoswap-signer@${VERSION} backup`));
    const version = launch(["--version"]);
    assert.equal(await version.exited(), 0);
    assert.equal(version.stdout().trim(), VERSION);
  });
});
