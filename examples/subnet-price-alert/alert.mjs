// Posts to Discord or Telegram when a subnet's alpha price moves past a threshold.
// Usage: DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/... node alert.mjs 64 5
import { Taoswap, TaoswapError } from "taoswap";

const [netuid = "64", threshold = "5"] = process.argv.slice(2);
// The API caches the subnet route for 2 minutes: reading it faster returns the same answer.
const MIN_EVERY_SECONDS = 120;
const everySeconds = Number(process.env.EVERY_SECONDS ?? MIN_EVERY_SECONDS);
if (!Number.isFinite(everySeconds) || everySeconds < MIN_EVERY_SECONDS) {
  console.error(`EVERY_SECONDS must be a number, ${MIN_EVERY_SECONDS} or more: the API caches a subnet's answer that long.`);
  process.exit(2);
}
const api = new Taoswap({ userAgent: "subnet-price-alert-example" });

async function post(url, body) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
}

const { DISCORD_WEBHOOK_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
const channels = [];
if (DISCORD_WEBHOOK_URL) {
  // A subnet's owner writes its name: one that holds @everyone must ping nobody.
  channels.push({ send: (text) => post(DISCORD_WEBHOOK_URL, { content: text, allowed_mentions: { parse: [] } }) });
}
if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  channels.push({ send: (text) => post(url, { chat_id: TELEGRAM_CHAT_ID, text }) });
}
if (channels.length === 0) channels.push({ send: async (text) => console.log(text) });

let firstBlock;
for (;;) {
  try {
    const subnet = await api.get("/v2/subnets/{netuid}/", {
      path: { netuid: Number(netuid) },
      query: { omit: "neurons,conviction,hyperparameters" },
    });
    // Another subnet can take the number: its price is another token's.
    if (subnet.first_block !== firstBlock) {
      firstBlock = subnet.first_block;
      for (const channel of channels) channel.baseline = subnet.price;
      console.log(`Watching SN${netuid} ${subnet.name} from ${subnet.price.toFixed(6)} TAO, alerting past ${threshold}%`);
    }
    for (const channel of channels) {
      const move = (subnet.price / channel.baseline - 1) * 100;
      if (Math.abs(move) >= Number(threshold)) {
        try {
          await channel.send(
            `SN${netuid} ${subnet.name}: alpha ${move > 0 ? "up" : "down"} ${Math.abs(move).toFixed(2)}% to ${subnet.price.toFixed(6)} TAO (from ${channel.baseline.toFixed(6)})`,
          );
          channel.baseline = subnet.price;
        } catch (error) {
          console.error(`notification failed, tried again at the next read: ${error.message}`);
        }
      }
    }
  } catch (error) {
    // Network failures and timeouts arrive as TaoswapError too, with the fetch error as `cause`.
    console.error(error instanceof TaoswapError ? `read skipped: ${error.message}` : error);
  }
  await new Promise((resolve) => setTimeout(resolve, everySeconds * 1000));
}
