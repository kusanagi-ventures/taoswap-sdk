/** Fails when a network runs another runtime than the one this package signs for: its users would meet a refusal first. */
import { setTimeout as sleep } from "node:timers/promises";
import { Chain, NETWORKS, type NetworkId } from "../src/chain.ts";
import { RuntimeMismatch } from "../src/pins.ts";
import { Rpc } from "../src/rpc.ts";

const ATTEMPTS = 3;

async function holds(network: NetworkId): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { specVersion, transactionVersion } = await new Chain(network, new Rpc(NETWORKS[network].rpc)).runtime();
      console.log(`${network}: every pin holds on runtime ${specVersion}, transaction version ${transactionVersion}`);
      return true;
    } catch (caught) {
      // A node that does not answer is asked again: only a runtime read and refused is a verdict.
      if (caught instanceof RuntimeMismatch || attempt === ATTEMPTS) {
        console.error(`${network}: ${caught instanceof Error ? caught.message : String(caught)}`);
        return false;
      }
      await sleep(20_000);
    }
  }
}

const verdicts = await Promise.all((Object.keys(NETWORKS) as NetworkId[]).map(holds));
process.exitCode = verdicts.every(Boolean) ? 0 : 1;
