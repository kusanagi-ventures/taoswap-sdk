import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const ALERT = fileURLToPath(new URL("../../../examples/subnet-price-alert/alert.mjs", import.meta.url));

/** Loaded before the example: the API answers READS one by one, a post whose body holds a REFUSED text gets a 503, and no wait lasts. */
const MOCKS = `
const reads = JSON.parse(process.env.READS);
const refused = JSON.parse(process.env.REFUSED);
const wait = globalThis.setTimeout;
globalThis.setTimeout = (run, ms) => (ms < 100_000 ? wait(run, ms) : reads.length > 0 ? setImmediate(run) : process.exit(0));
globalThis.fetch = async (request, init) => {
  const { hostname } = new URL(request.url ?? request);
  if (hostname === "api.taoswap.org") return Response.json(reads.shift());
  const body = JSON.parse(init.body);
  const post = hostname + ": " + (body.content ?? body.text);
  const taken = !refused.some((text) => post.includes(text));
  if (taken) console.log(post);
  return new Response("", { status: taken ? 200 : 503 });
};`;

interface Read {
  price: number;
  first_block: number;
}

/** The alerts that Discord and Telegram took over those reads of SN64, past 5 %. */
async function alerts(reads: Read[], refused: string[] = []): Promise<string[]> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(MOCKS)}`, ALERT, "64", "5"],
    {
      env: {
        PATH: process.env.PATH,
        READS: JSON.stringify(reads.map((read) => ({ id: 64, name: "Chutes", ...read }))),
        REFUSED: JSON.stringify(refused),
        DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1",
        TELEGRAM_BOT_TOKEN: "1:a",
        TELEGRAM_CHAT_ID: "1",
      },
    },
  );
  return stdout.split("\n").filter((line) => /^(discord|api\.telegram)/.test(line));
}

describe("subnet-price-alert", () => {
  it("tells each channel the whole move since the last alert that reached it", async () => {
    const reads = [0.05, 0.053, 0.054].map((price) => ({ price, first_block: 100 }));
    assert.deepEqual(await alerts(reads, ["discord.com: SN64 Chutes: alpha up 6.00%"]), [
      "api.telegram.org: SN64 Chutes: alpha up 6.00% to 0.053000 TAO (from 0.050000)",
      "discord.com: SN64 Chutes: alpha up 8.00% to 0.054000 TAO (from 0.050000)",
    ]);
  });

  it("starts again when another subnet takes the number", async () => {
    const reads = [
      { price: 0.05, first_block: 100 },
      { price: 0.01, first_block: 900 },
      { price: 0.011, first_block: 900 },
    ];
    assert.deepEqual(await alerts(reads), [
      "discord.com: SN64 Chutes: alpha up 10.00% to 0.011000 TAO (from 0.010000)",
      "api.telegram.org: SN64 Chutes: alpha up 10.00% to 0.011000 TAO (from 0.010000)",
    ]);
  });
});
