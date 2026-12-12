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

async function notify(text) {
  const { DISCORD_WEBHOOK_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
  const posts = [];
  if (DISCORD_WEBHOOK_URL) {
    posts.push(
      fetch(DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // A subnet's owner writes its name: one that holds @everyone must ping nobody.
        body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
      }),
    );
  }
  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    posts.push(
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
      }),
    );
  }
  if (posts.length === 0) console.log(text);
  for (const response of await Promise.all(posts)) {
    if (!response.ok) console.error(`notification failed: ${response.status} ${await response.text()}`);
  }
}

let baseline;
for (;;) {
  try {
    const subnet = await api.get("/v2/subnets/{netuid}/", {
      path: { netuid: Number(netuid) },
      query: { omit: "neurons,conviction,hyperparameters" },
    });
    if (baseline === undefined) {
      baseline = subnet.price;
      console.log(`Watching SN${netuid} ${subnet.name} from ${baseline.toFixed(6)} TAO, alerting past ${threshold}%`);
    }
    const move = (subnet.price / baseline - 1) * 100;
    if (Math.abs(move) >= Number(threshold)) {
      await notify(
        `SN${netuid} ${subnet.name}: alpha ${move > 0 ? "up" : "down"} ${Math.abs(move).toFixed(2)}% to ${subnet.price.toFixed(6)} TAO (from ${baseline.toFixed(6)})`,
      );
      baseline = subnet.price;
    }
  } catch (error) {
    // Network failures and timeouts arrive as TaoswapError too, with the fetch error as `cause`.
    console.error(error instanceof TaoswapError ? `read skipped: ${error.message}` : error);
  }
  await new Promise((resolve) => setTimeout(resolve, everySeconds * 1000));
}
