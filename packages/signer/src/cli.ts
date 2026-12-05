#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { isNetworkId, NETWORKS } from "./chain.ts";
import { createSignerServer, VERSION } from "./server.ts";
import { policyFile, recoveryPhrase, signerHome, walletAddress } from "./store.ts";

const help = `taoswap-signer ${VERSION}: an MCP server that keeps a Bittensor wallet on this machine and signs stake trades for an AI agent.

Usage:
  npx -y taoswap-signer@latest            serves MCP over stdio, to the client that starts it
    --network <finney|testnet>            or TAOSWAP_SIGNER_NETWORK: finney, the Bittensor mainnet, by default
    --rpc <https url>                     or TAOSWAP_SIGNER_RPC: the node's JSON-RPC over HTTPS, the network's public node by default
  npx taoswap-signer backup               prints the wallet's recovery phrase, to a terminal alone
  npx taoswap-signer where                prints the wallet's address and the files it keeps

Environment:
  TAOSWAP_SIGNER_HOME                     the folder of the wallet, the policy and the journal (~/.config/taoswap-signer)
  TAOSWAP_SIGNER_PASSWORD                 seals the wallet file when it is created, and opens it afterwards

It signs stakes, unstakes and swaps between subnets, each as one price-limited call, inside the caps of the policy file, which only
you edit. It never signs a transfer. It serves stdio alone: there is no HTTP mode.`;

function fail(message: string): never {
  console.error(`taoswap-signer: ${message}`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}
const parsed = (() => {
  try {
    const options = { help: { type: "boolean" }, network: { type: "string" }, rpc: { type: "string" } } as const;
    return parseArgs({ args, options, allowPositionals: true });
  } catch {
    return undefined;
  }
})();
if (!parsed || parsed.values.help || parsed.positionals.length > 1) {
  console.log(help);
  process.exit(parsed?.values.help ? 0 : 2);
}

const network = (parsed.values.network ?? process.env.TAOSWAP_SIGNER_NETWORK?.trim()) || "finney";
if (!isNetworkId(network)) fail(`--network must be finney or testnet: got ${network}`);
const rpcUrl = (parsed.values.rpc ?? process.env.TAOSWAP_SIGNER_RPC?.trim()) || undefined;
if (rpcUrl !== undefined) {
  let url: URL | undefined;
  try {
    url = new URL(rpcUrl);
  } catch {
    url = undefined;
  }
  const local = url?.hostname === "localhost" || url?.hostname === "127.0.0.1" || url?.hostname === "[::1]";
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local)))
    fail(`--rpc must be an https URL, or http on this machine: got ${rpcUrl}`);
}
const home = signerHome();
const password = process.env.TAOSWAP_SIGNER_PASSWORD || undefined;
const [command] = parsed.positionals;

if (command === undefined) {
  serveStdio(() => createSignerServer({ network, home, password, rpcUrl }), {
    onerror: (error) => console.error(`taoswap-signer: ${error.message}`),
  });
} else if (command === "where") {
  try {
    console.log(`wallet   ${walletAddress(home) ?? "none yet: the create_wallet tool makes it"}`);
    console.log(`folder   ${home}`);
    console.log(`policy   ${policyFile(home, network)} (${NETWORKS[network].name})`);
  } catch (caught) {
    fail(caught instanceof Error ? caught.message : String(caught));
  }
} else if (command === "backup") {
  // A pipe or a file would hand the phrase to whatever started the command, an agent's shell included.
  if (!process.stdout.isTTY || !process.stdin.isTTY)
    fail("backup prints the recovery phrase to a terminal alone: run it yourself, in your own terminal.");
  try {
    const phrase = recoveryPhrase(home, password);
    console.log(`Wallet ${walletAddress(home)}\n\nRecovery phrase, to write down offline and share with nobody:\n\n  ${phrase}\n`);
    console.log("It restores this wallet in btcli, polkadot.js and taoswap.org. Clear this terminal once it is written down.");
  } catch (caught) {
    fail(caught instanceof Error ? caught.message : String(caught));
  }
} else fail(`unknown command ${command}: see --help`);
