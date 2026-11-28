# Subnet price alert

Watches one subnet's alpha price and posts to a Discord webhook or a Telegram chat when it moves more than a threshold from the last alert. Without either, it prints the alert.

```sh
npm install taoswap
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/... node alert.mjs 64 5
TELEGRAM_BOT_TOKEN=123:abc TELEGRAM_CHAT_ID=-100123 node alert.mjs 64 5
```

The arguments are the netuid and the move in percent. `EVERY_SECONDS` sets the pace: 120 by default and at least, since the API caches a subnet's answer for 2 minutes.

## The code

```js
import { Taoswap, TaoswapError } from "taoswap";

const api = new Taoswap({ userAgent: "subnet-price-alert-example" });
let baseline;
for (;;) {
  try {
    const subnet = await api.get("/v2/subnets/{netuid}/", { path: { netuid: 64 }, query: { omit: "neurons,conviction,hyperparameters" } });
    baseline ??= subnet.price;
    const move = (subnet.price / baseline - 1) * 100;
    if (Math.abs(move) >= 5) {
      await notify(
        `SN64 ${subnet.name}: alpha ${move > 0 ? "up" : "down"} ${Math.abs(move).toFixed(2)}% to ${subnet.price.toFixed(6)} TAO`,
      );
      baseline = subnet.price;
    }
  } catch (error) {
    // API errors, network failures and timeouts alike.
    console.error(error instanceof TaoswapError ? `read skipped: ${error.message}` : error);
  }
  await new Promise((resolve) => setTimeout(resolve, 120_000));
}
```

`alert.mjs` adds the arguments and `notify()`, which posts to Discord or Telegram.

## What it calls

- `GET https://api.taoswap.org/v2/subnets/64/?omit=neurons,conviction,hyperparameters` on every read: `price` is in TAO per alpha.

No API key. The `taoswap` client paces requests and waits out a `429`. Keep the webhook URL and the bot token out of the code: they are secrets.
