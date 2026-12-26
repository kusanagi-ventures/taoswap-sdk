import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { DEFAULT_APP_URL, LIMIT_ORDER_EXPIRY_DAYS, limitOrderLink, tradeLink, transferLink, walletCreationLink } from "../src/index.ts";

const hotkey = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
const recipient = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const mcp = { utm: { source: "taoswap-mcp", medium: "mcp" } };

const shared = (name: string) => JSON.parse(readFileSync(new URL(`../../../test/${name}.json`, import.meta.url), "utf8"));
const rules = shared("rules");

/** What `build` returns, or null when it refuses. */
const orNull = (build: () => string) => {
  try {
    return build();
  } catch (error) {
    assert.ok(error instanceof TypeError, String(error));
    return null;
  }
};

describe("the rules every package shares", () => {
  it("write each link, and refuse the same ones", () => {
    const builders = { trade: tradeLink, limit: limitOrderLink, transfer: transferLink };
    for (const { open, with: params, url } of shared("action_link_vectors").links)
      assert.equal(
        orNull(() => builders[open as "trade"](params)),
        url,
        JSON.stringify(params),
      );
  });

  it("write each amount, and refuse the same ones", () => {
    for (const { text, link } of rules.amounts) {
      const url = orNull(() => tradeLink({ sell: "tao", buy: 64, amount: text }));
      assert.equal(url && new URL(url).searchParams.get("amount"), link, JSON.stringify(text));
    }
  });

  it("refuse each address but the ones whose checksum alone is wrong", () => {
    for (const { address, problem } of rules.addresses)
      assert.equal(orNull(() => transferLink({ to: address, amount: 1 })) === null, problem !== null && problem !== "checksum", address);
  });
});

describe("trade links", () => {
  it("prefill a stake, an unstake and a swap between subnets on the swap page", () => {
    assert.equal(tradeLink({ sell: "tao", buy: 64, amount: 10 }), "https://taoswap.org/?sell=tao&buy=64&amount=10");
    assert.equal(tradeLink({ sell: 64, buy: "tao", amount: "250.5" }), "https://taoswap.org/?sell=64&buy=tao&amount=250.5");
    assert.equal(tradeLink({ sell: 64, buy: 18, amount: 0.25 }), "https://taoswap.org/?sell=64&buy=18&amount=0.25");
    assert.equal(tradeLink({ sell: "tao", buy: 0, amount: 1 }), "https://taoswap.org/?sell=tao&buy=root&amount=1", "netuid 0 is root");
    assert.equal(tradeLink({ sell: 0, buy: 64, amount: 1 }), "https://taoswap.org/?sell=root&buy=64&amount=1");
  });

  it("name the validator, then the campaign fields", () => {
    assert.equal(
      tradeLink({ sell: "tao", buy: 64, amount: 10, hotkey }, mcp),
      `https://taoswap.org/?sell=tao&buy=64&amount=10&hotkey=${hotkey}&utm_source=taoswap-mcp&utm_medium=mcp`,
    );
  });

  it("refuse a trade without two assets, a netuid out of range and a malformed hotkey", () => {
    assert.throws(() => tradeLink({ sell: "tao", buy: "tao", amount: 1 }), /two different assets/);
    assert.throws(() => tradeLink({ sell: 64, buy: 64, amount: 1 }), /two different assets/);
    assert.throws(() => tradeLink({ sell: 0, buy: 0, amount: 1 }), /sell and buy are both root/);
    assert.throws(() => tradeLink({ sell: "tao", buy: 65536, amount: 1 }), /netuid from 0 to 65535: got 65536/);
    assert.throws(() => tradeLink({ sell: "tao", buy: -1, amount: 1 }), /netuid from 0 to 65535/);
    assert.throws(() => tradeLink({ sell: "tao", buy: 6.5, amount: 1 }), /netuid from 0 to 65535/);
    assert.throws(() => tradeLink({ sell: "TAO" as "tao", buy: 64, amount: 1 }), /sell must be "tao" or a netuid/);
    assert.throws(() => tradeLink({ sell: "tao", buy: "64" as unknown as number, amount: 1 }), /buy must be "tao" or a netuid/);
    assert.throws(
      () => tradeLink({ sell: "tao", buy: 64, amount: 1, hotkey: hotkey.replace("5F", "1F") }),
      /hotkey must be a Bittensor SS58/,
    );
    assert.throws(() => tradeLink({ sell: "tao", buy: 64, amount: 1, hotkey: `${hotkey}0` }), /48 base58 characters/);
    assert.throws(() => tradeLink({ sell: "tao", buy: 64, amount: 1, hotkey: hotkey.replace("Q", "0") }), /hotkey must be/);
  });
});

describe("amounts", () => {
  const amount = (value: number | string) => new URL(tradeLink({ sell: "tao", buy: 64, amount: value })).searchParams.get("amount");

  it("write a plain decimal, without an exponent or padding zeros", () => {
    assert.equal(amount(0.000001), "0.000001");
    assert.equal(amount(1e21), "1000000000000000000000");
    assert.equal(amount("007.500"), "7.5");
    assert.equal(amount("1.2345600000"), "1.23456");
    assert.equal(amount("0.123456"), "0.123456");
    assert.equal(amount(123456789.123), "123456789.123");
    assert.match(limitOrderLink({ side: "buy", netuid: 64, price: 5e-9 }), /price=0\.000000005$/);
  });

  it("refuse zero, a negative, a non-finite number, a seventh decimal and anything but plain digits", () => {
    for (const value of [
      0,
      "0",
      "0.000",
      -1,
      "-1",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      0.1 + 0.2,
      1e-7,
      "0.0000001",
      1.0000001,
      "1e-7",
      " 1",
      "1,5",
      ".5",
      "5.",
      "",
      "0x10",
    ]) {
      assert.throws(() => amount(value), /amount must be a positive decimal with at most 6 decimals/, String(value));
    }
    assert.throws(() => tradeLink({ sell: "tao", buy: 64, amount: undefined as unknown as number }), /got undefined/);
  });

  it("read a long run of zeros in linear time", () => {
    const zeros = "0".repeat(200_000);
    const started = performance.now();
    assert.equal(amount(`1.${zeros}`), "1");
    assert.throws(() => amount(`1.${zeros}1`), /at most 6 decimals/);
    assert.ok(performance.now() - started < 1000, "200,000 zeros took over a second");
  });
});

describe("limit order links", () => {
  it("mirror the limit page's own address: side and netuid, amount or usd, price, expiry", () => {
    assert.equal(
      limitOrderLink({ side: "buy", netuid: 64, amount: 10, price: "0.05", expiryDays: 7 }),
      "https://taoswap.org/swap/limit?buy=64&amount=10&price=0.05&expiry=7",
    );
    assert.equal(
      limitOrderLink({ side: "sell", netuid: 64, amount: "all", price: 0.09 }, mcp),
      "https://taoswap.org/swap/limit?sell=64&amount=all&price=0.09&utm_source=taoswap-mcp&utm_medium=mcp",
    );
    assert.equal(limitOrderLink({ side: "buy", netuid: 18, usd: "25.5" }), "https://taoswap.org/swap/limit?buy=18&usd=25.5");
    assert.equal(limitOrderLink({ side: "sell", netuid: 18 }), "https://taoswap.org/swap/limit?sell=18");
    assert.deepEqual(LIMIT_ORDER_EXPIRY_DAYS, [1, 7, 30]);
  });

  it("keep within the decimals the page reads: 6 for the amount, 9 for the price, 2 for dollars", () => {
    assert.match(limitOrderLink({ side: "buy", netuid: 64, amount: "0.123456" }), /amount=0\.123456(&|$)/);
    assert.throws(() => limitOrderLink({ side: "buy", netuid: 64, amount: "0.1234567" }), /at most 6 decimals/);
    assert.match(limitOrderLink({ side: "buy", netuid: 64, price: "0.000000001" }), /price=0\.000000001$/);
    assert.throws(() => limitOrderLink({ side: "buy", netuid: 64, price: "0.0000000001" }), /price must be .* at most 9 decimals/);
    assert.throws(() => limitOrderLink({ side: "buy", netuid: 64, usd: 10.005 }), /usd must be .* at most 2 decimals/);
  });

  it("refuse root, a whole-position buy, amount with usd, and an expiry the page does not offer", () => {
    assert.throws(() => limitOrderLink({ side: "buy", netuid: 0, amount: 1 }), /from 1 to 65535, as limit orders refuse root/);
    assert.throws(() => limitOrderLink({ side: "buy", netuid: 64, amount: "all" }), /needs side "sell"/);
    assert.throws(() => limitOrderLink({ side: "sell", netuid: 64, amount: 1, usd: 1 }), /amount or usd, not both/);
    assert.throws(() => limitOrderLink({ side: "sell", netuid: 64, expiryDays: 3 as 1 }), /expiryDays must be 1, 7 or 30: got 3/);
    assert.throws(() => limitOrderLink({ side: "short" as "sell", netuid: 64 }), /side must be "buy" or "sell"/);
  });
});

describe("transfer and wallet links", () => {
  it("prefill the send page with the recipient and the TAO amount", () => {
    assert.equal(transferLink({ to: recipient, amount: "1.5" }), `https://taoswap.org/send?to=${recipient}&amount=1.5`);
    assert.throws(() => transferLink({ to: "5Grwva", amount: 1 }), /to must be a Bittensor SS58 address/);
    assert.throws(() => transferLink({ to: recipient, amount: 0 }), /amount must be a positive decimal/);
    assert.throws(() => transferLink({ to: recipient, amount: "1.0000001" }), /amount must be a positive decimal with at most 6 decimals/);
  });

  it("open the wallet creation page", () => {
    assert.equal(walletCreationLink(), "https://taoswap.org/wallet/create");
    assert.equal(walletCreationLink(mcp), "https://taoswap.org/wallet/create?utm_source=taoswap-mcp&utm_medium=mcp");
  });
});

describe("link options", () => {
  it("take another app origin, and encode the campaign fields", () => {
    assert.equal(DEFAULT_APP_URL, "https://taoswap.org");
    assert.equal(walletCreationLink({ appUrl: "http://localhost:4200" }), "http://localhost:4200/wallet/create");
    assert.equal(
      walletCreationLink({ utm: { source: "my bot", campaign: "a&b=c", medium: "" } }),
      "https://taoswap.org/wallet/create?utm_source=my+bot&utm_campaign=a%26b%3Dc",
    );
    const url = new URL(transferLink({ to: recipient, amount: 2 }, { utm: { content: "x?y#z" } }));
    assert.equal(url.searchParams.get("utm_content"), "x?y#z");
    assert.equal(url.hash, "");
  });

  it("refuse an app URL that is not a bare http or https origin", () => {
    for (const appUrl of [
      "taoswap.org",
      "javascript:alert(1)",
      "ftp://taoswap.org",
      "https://taoswap.org/swap",
      "https://a:b@taoswap.org",
      "https://taoswap.org/?x=1",
      "https://taoswap.org/#x",
    ]) {
      assert.throws(() => walletCreationLink({ appUrl }), /appUrl must be an http or https origin/, appUrl);
    }
    assert.throws(() => walletCreationLink({ utm: { source: 1 as unknown as string } }), /utm\.source must be a string/);
  });
});
