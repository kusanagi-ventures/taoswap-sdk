#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { isNetworkId, NETWORKS } from "./chain.ts";
import { createSignerServer, VERSION } from "./server.ts";
import { policyFile, recoveryPhrase, signerHome, walletAddress, walletSealed, writeDefaultPolicy } from "./store.ts";

const help = `taoswap-signer ${VERSION}: an MCP server that keeps a Bittensor wallet on this machine and signs stake trades for an AI agent.

Usage:
  npx -y taoswap-signer@latest            serves MCP over stdio, to the client that starts it
    --network <finney|testnet>            or TAOSWAP_SIGNER_NETWORK: finney, the Bittensor mainnet, by default
    --rpc <https url>                     or TAOSWAP_SIGNER_RPC: the node's JSON-RPC over HTTPS, the network's public node by default
  npx -y taoswap-signer@${VERSION} backup      prints the wallet's recovery phrase, when run in a terminal
  npx -y taoswap-signer@${VERSION} where       prints the wallet's address, its folder and its policy file
  npx -y taoswap-signer@${VERSION} policy      writes the policy file with the default limits where it is missing

Environment, the same for the server and for these commands:
  TAOSWAP_SIGNER_HOME                     the folder of the wallet, the policy and the journal, an absolute path (~/.config/taoswap-signer)
  TAOSWAP_SIGNER_PASSWORD                 seals the wallet file when it is created, and opens it afterwards

It signs stakes, unstakes and swaps between subnets, each as one call that fills whole or fails, price-limited outside root, inside
the caps of the policy file, which only you edit. It never signs a transfer. It serves stdio alone: there is no HTTP mode.`;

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
  } catch (caught) {
    return fail(`${caught instanceof Error ? caught.message : "unknown option"}: see --help`);
  }
})();
if (parsed.values.help) {
  console.log(help);
  process.exit(0);
}
if (parsed.positionals.length > 1) fail(`one command at most, got ${parsed.positionals.join(" ")}: see --help`);

// An option given empty is refused, never read as the default: the default network is the mainnet.
const network = parsed.values.network ?? (process.env.TAOSWAP_SIGNER_NETWORK?.trim() || "finney");
if (!isNetworkId(network)) fail(`--network must be finney or testnet: got ${network || "nothing"}`);
const rpcUrl = parsed.values.rpc ?? (process.env.TAOSWAP_SIGNER_RPC?.trim() || undefined);
if (rpcUrl !== undefined) {
  const url = URL.canParse(rpcUrl) ? new URL(rpcUrl) : undefined;
  const local = url?.hostname === "localhost" || url?.hostname === "127.0.0.1" || url?.hostname === "[::1]";
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local)))
    fail("--rpc must be an https URL, or http on this machine");
  if (url.username || url.password) fail("--rpc must not carry a user name or a password");
}
const home = (() => {
  try {
    return signerHome();
  } catch (caught) {
    return fail(caught instanceof Error ? caught.message : String(caught));
  }
})();
const password = process.env.TAOSWAP_SIGNER_PASSWORD || undefined;
const [command] = parsed.positionals;

if (command === undefined) {
  serveStdio(() => createSignerServer({ network, home, password, rpcUrl }), {
    onerror: (error) => console.error(`taoswap-signer: ${error.message}`),
  });
} else if (command === "where") {
  try {
    const address = walletAddress(home);
    console.log(`wallet   ${address ?? "none yet: the create_wallet tool makes it"}`);
    if (address) console.log(`phrase   ${walletSealed(home) ? "sealed under TAOSWAP_SIGNER_PASSWORD" : "in clear in wallet.json"}`);
    console.log(`folder   ${home}`);
    console.log(`policy   ${policyFile(home, network)} (${NETWORKS[network].name})`);
  } catch (caught) {
    fail(caught instanceof Error ? caught.message : String(caught));
  }
} else if (command === "policy") {
  try {
    const written = writeDefaultPolicy(home, network);
    console.log(`${written ? "written with the default limits" : "already there, left as it is"}: ${policyFile(home, network)}`);
  } catch (caught) {
    fail(caught instanceof Error ? caught.message : String(caught));
  }
} else if (command === "backup") {
  // Keeps the phrase out of a pipe or a file by accident. A program running as the user can still give the command a terminal.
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
