import { limitOrderLink, tradeLink, transferLink, walletCreationLink } from "taoswap";
import { z } from "zod";
import { callLine, DEFAULT_TOLERANCE_PERCENT, type TradeCall, tradeCall } from "./call.ts";
import { type ComputedTool, ensureAbout, type Reads, Refused, refusingMissingSubnet, round, SUBNET_QUERY } from "./computed.ts";
import {
  buysAboveMarket,
  DEFAULT_FEE,
  estimateLimit,
  estimateTrade,
  feeRate,
  leastStake,
  MIN_STAKE_TAO,
  type Pool,
  priceMovePercent,
  servedFee,
  taoMoved,
  tradeFee,
} from "./estimate.ts";
import { wrongAddress } from "./ss58.ts";

export interface Check {
  check: string;
  /** The API request the check read, when it read one. */
  url?: string;
}

export interface Prepared {
  structured: {
    url: string;
    action: Record<string, unknown>;
    estimate?: Record<string, unknown>;
    call?: Record<string, unknown>;
    checks: Check[];
  };
  text: string;
}

/** Marks the links this server hands out, so the app can count the visits they bring. */
export const UTM = { source: "taoswap-mcp", medium: "mcp" };
const VALIDATOR_QUERY = { page_size: 500 };
const VALIDATOR_PAGES = 4;
const NO_LINK = " No link was prepared.";
const APP_SHOWS = "The app shows the live quote, slippage and fees before the user signs.";
const OPEN = "Link for the user to open, review and sign in their own wallet";
export const SIGNERS =
  "the Bittensor SDK or polkadot.js signs it as written; btcli and the taoswap-signer server build their own call, at the price they read then, so give them its hotkey and tolerance_percent too, or they pick their own";
const HOUSE = "No hotkey was named: the call stakes with Taoswap's validator (Kusanagi), the app's default.";

/** Wallets a user creates on their own machine, where the recovery phrase stays. */
const LOCAL_WALLETS = [
  { with: "btcli", how: "the user runs `btcli wallet create` in their own terminal" },
  {
    with: "taoswap-signer",
    how: "an MCP server the user adds with `npx -y taoswap-signer@latest`, whose create_wallet keeps the phrase in a file and returns the address alone",
  },
];

const asset = z.union([z.literal("tao"), z.number().int().min(0).max(65535)]);
/** An amount or a price. The most the chain's u64 holds takes 21 characters. */
const decimalInput = z.union([z.number(), z.string().max(40)]);
const checks = z.array(z.object({ check: z.string(), url: z.string().optional() }));
const output = (action: z.ZodObject, estimate?: z.ZodObject, call?: z.ZodObject) =>
  z.object({
    url: z.string(),
    action,
    ...(estimate ? { estimate: estimate.optional() } : {}),
    ...(call ? { call: call.optional() } : {}),
    checks,
  });

const unitOf = (side: "tao" | number) => (side === "tao" ? "TAO" : side === 0 ? "TAO staked on root" : `alpha of subnet ${side}`);
const percent = (value: number) => `${Number(value.toPrecision(3))}%`;
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** Builds the link, turning a value out of format into a refusal the model can correct. */
function linkOrRefuse(build: () => string): string {
  try {
    return build();
  } catch (caught) {
    if (caught instanceof TypeError) throw new Refused(`${caught.message}. No link was prepared.`);
    throw caught;
  }
}

function checkAddress(name: string, address: string): Check {
  const wrong = wrongAddress(address);
  if (wrong) throw new Refused(`${name} ${wrong}.${NO_LINK}`);
  return { check: `${name} ${address} is a Bittensor address: SS58 prefix 42, checksum valid` };
}

async function readSubnet(
  { client, signal }: Reads,
  netuid: number,
): Promise<{ price: number | undefined; pool: Pool | undefined; fee: number | undefined; check: Check }> {
  const url = client.url(`/v2/subnets/${netuid}/`, SUBNET_QUERY);
  const read = () => client.get("/v2/subnets/{netuid}/", { path: { netuid }, query: SUBNET_QUERY, signal });
  const row = await refusingMissingSubnet(netuid, url, read, NO_LINK);
  ensureAbout(netuid, row.id, url, NO_LINK);
  const figures = [row.price, row.root_in_pool, row.alpha_in_pool].map((n) =>
    typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined,
  );
  const [price, tao, alpha] = figures;
  const pool = price !== undefined && tao !== undefined && alpha !== undefined ? { price, tao, alpha } : undefined;
  return { price, pool, fee: servedFee(row.swap_fee_rate), check: { check: `subnet ${netuid} exists`, url } };
}

async function validates({ client, signal }: Reads, netuid: number, hotkey: string): Promise<{ listed: boolean; url: string }> {
  const url = client.url(`/v2/subnets/${netuid}/validators/`, VALIDATOR_QUERY);
  const read = async () => {
    for (let page = 1; page <= VALIDATOR_PAGES; page++) {
      const query = { ...VALIDATOR_QUERY, ...(page > 1 ? { page } : {}) };
      const answer = await client.get("/v2/subnets/{netuid}/validators/", { path: { netuid }, query, signal });
      ensureAbout(netuid, answer.netuid, url, NO_LINK);
      if (answer.results.some((row) => row.hotkey === hotkey)) return true;
      if (!answer.pagination.has_next) return false;
    }
    return false;
  };
  const listed = await refusingMissingSubnet(netuid, url, read, NO_LINK);
  return { listed, url };
}

/**
 * A stake's hotkey must be among the validators of the subnet bought. A position sold can outlive its validator's permit or
 * registration, and taoswap.org refuses a hotkey that holds none, so an unstake or a swap only reports one missing from the list.
 */
async function checkValidator(context: Reads, netuid: number, hotkey: string, stake: boolean): Promise<{ check: Check; listed: boolean }> {
  const { listed, url } = await validates(context, netuid, hotkey);
  if (!listed && stake)
    throw new Refused(
      `hotkey ${hotkey} is not a validator of subnet ${netuid} (GET ${url}). Ask the user for a validator listed there, or leave hotkey out to let the app pick. No link was prepared.`,
    );
  const check = listed
    ? `hotkey ${hotkey} is a validator of subnet ${netuid}`
    : `hotkey ${hotkey} is not among subnet ${netuid}'s validators today; taoswap.org checks that the user holds a position with it`;
  return { check: { check, url }, listed };
}

type TradeType = "stake" | "unstake" | "swap";

/** Whose stake a trade moves, as its sentence ends. */
function counterparty(type: TradeType, hotkey: string | undefined, onBought: string): string {
  if (!hotkey)
    return {
      stake: ", with the app's preferred validator",
      unstake: ", from the largest position",
      swap: ", from the largest position to the app's preferred validator",
    }[type];
  return {
    stake: `, with validator ${hotkey}`,
    unstake: `, from the position with validator ${hotkey}`,
    swap: `, from the position with validator ${hotkey}; the app picks the validator on ${onBought}`,
  }[type];
}

/** What a call's amounts and its limit_price hold, as its note says it. */
function limitSentence(
  type: TradeType,
  signable: TradeCall,
  tolerance: number,
  sell: "tao" | number,
  buy: "tao" | number,
  served: number | undefined,
): string {
  if (!signable.call || signable.referencePrice === undefined)
    return type === "stake"
      ? "Amounts are in rao. Free TAO and root trade one for one, so the call carries no price limit."
      : "Amounts are in rao. Root and free TAO trade one for one, which limit_price only repeats: the call fails when the position holds less than the amount.";
  const fee = percent(feeRate(served ?? DEFAULT_FEE) * 100);
  const feeLeftOut = `The pool's fee, ${fee}${served === undefined ? " by default" : ""}, is left out`;
  if (type === "swap")
    return `Amounts are in rao. limit_price is the least average rate, alpha of subnet ${buy} per alpha of subnet ${sell} sold, times 1e9: ${percent(tolerance)} under the ${round(signable.referencePrice)} that the API's last prices give. The call fails rather than fill below it, the trade's own impact included. ${feeLeftOut}: what arrives can be that much under it.`;
  return `Amounts are in rao, limit_price in rao per alpha: ${percent(tolerance)} ${type === "stake" ? "above" : "below"} the API's last price of ${signable.referencePrice} TAO per alpha. The call fails rather than fill once the pool's price passes it, the trade's own impact included. ${feeLeftOut}.`;
}

const prepareTrade: ComputedTool = {
  name: "prepare_trade",
  title: "Prepare a trade",
  operations: ["/v2/subnets/{netuid}/", "/v2/subnets/{netuid}/validators/"],
  description: `Prepares a stake, an unstake or a swap between two subnets as a taoswap.org link that the user opens, reviews and signs in their own wallet; it signs and sends nothing. sell "tao" and buy a netuid stakes, sell a netuid and buy "tao" unstakes, two netuids swap; root is netuid 0, which the link writes root. The amount is in the sold asset. The hotkey names the validator to stake to on a stake, else the position sold: on a swap, the position on the subnet sold, the app picking the validator on the subnet bought. Checks that each subnet exists and, on a stake, that the hotkey is a validator of the subnet bought; on an unstake or a swap, a hotkey missing from the validators of the subnet sold is reported, not refused, since taoswap.org checks that the user holds a position with it. Then estimates what the trade receives from the subnet's price and pool reserves; the app shows the live quote. For a user whose Bittensor wallet is on the machine the assistant runs on, the answer also carries \`call\`, the same trade as an unsigned chain call with a price limit, to sign once the user has seen it and approves: ${SIGNERS}. A swap's call leaves the stake with the same validator on the subnet bought, so it comes only where that hotkey validates there too. This server signs nothing and takes no key.`,
  input: z.strictObject({
    sell: asset.describe('What the user pays: "tao" for free TAO, or the netuid whose alpha they sell (0 for TAO staked on root).'),
    buy: asset.describe('What the user gets: "tao" for free TAO, or the netuid whose alpha they buy (0 for TAO staked on root).'),
    amount: decimalInput.describe(
      'How much of the sold asset: TAO when sell is "tao", else alpha of the sold subnet. Positive, at most 6 decimals, the precision taoswap.org takes; a string such as "1.5" keeps it exact.',
    ),
    hotkey: z
      .string()
      .optional()
      .describe(
        "The validator's SS58 hotkey. On a stake, the one to stake to; on an unstake or a swap, the one whose position on the sold subnet is sold, and on a swap the app picks the validator on the bought subnet. Leave it out to let the app pick its preferred validator or the largest position: `call` then stakes with Taoswap's validator, and needs the hotkey to unstake or to swap.",
      ),
    tolerance_percent: z
      .number()
      .min(0.01)
      .max(50)
      .optional()
      .describe(
        `For \`call\` only: how far, in percent, the price may sit from the API's last price before the call fails rather than fill, the trade's own price impact included. ${DEFAULT_TOLERANCE_PERCENT} by default. The link leaves slippage to the app.`,
      ),
  }),
  output: output(
    z.object({
      type: z.enum(["stake", "unstake", "swap"]),
      sell: asset,
      buy: asset,
      amount: z.string(),
      amount_unit: z.string(),
      hotkey: z.string().optional(),
    }),
    z.object({
      receive: z.number(),
      receive_unit: z.string(),
      price_impact_percent: z.number(),
      fee_percent: z.number(),
      prices: z.record(z.string(), z.number()),
      note: z.string(),
    }),
    z.object({
      pallet: z.literal("SubtensorModule"),
      method: z.enum(["add_stake", "add_stake_limit", "remove_stake_limit", "swap_stake_limit"]),
      args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
      tolerance_percent: z.number().optional(),
      reference_price: z.number().optional(),
      reference_price_unit: z.string().optional(),
      note: z.string(),
    }),
  ),
  async run(args, context): Promise<Prepared> {
    const { sell, buy, amount, hotkey, tolerance_percent } = args as {
      sell: "tao" | number;
      buy: "tao" | number;
      amount: number | string;
      hotkey?: string;
      tolerance_percent?: number;
    };
    const local = hotkey === undefined ? [] : [checkAddress("hotkey", hotkey)];
    const url = linkOrRefuse(() => tradeLink({ sell, buy, amount, ...(hotkey === undefined ? {} : { hotkey }) }, { utm: UTM }));
    const linkAmount = new URL(url).searchParams.get("amount") ?? "";
    const type: TradeType = sell === "tao" ? "stake" : buy === "tao" ? "unstake" : "swap";
    const netuids = [sell, buy].filter((side): side is number => side !== "tao");
    // The hotkey names the validator staked to on a stake, and the position sold otherwise.
    const hotkeyNetuid = type === "stake" ? buy : sell;
    const [subnets, validator, kept] = await Promise.all([
      Promise.all(netuids.map((netuid) => readSubnet(context, netuid))),
      hotkey === undefined || typeof hotkeyNetuid !== "number"
        ? undefined
        : checkValidator(context, hotkeyNetuid, hotkey, type === "stake"),
      // swap_stake_limit carries one hotkey: the call leaves the stake with it on the subnet bought, where it must validate too.
      hotkey !== undefined && typeof sell === "number" && typeof buy === "number" && sell > 0 && buy > 0
        ? validates(context, buy, hotkey)
        : undefined,
    ]);
    const confirmed = [
      ...local,
      ...subnets.map((subnet) => subnet.check),
      ...(validator?.listed ? [validator.check] : []),
      ...(kept?.listed ? [{ check: `hotkey ${hotkey} is a validator of subnet ${buy}`, url: kept.url }] : []),
    ];
    const found = [...confirmed, ...(validator && !validator.listed ? [validator.check] : [])];
    const pools = new Map(netuids.flatMap((netuid, i) => (subnets[i]?.pool ? [[netuid, subnets[i].pool] as const] : [])));
    const prices = new Map(netuids.flatMap((netuid, i) => (subnets[i]?.price ? [[netuid, subnets[i].price] as const] : [])));
    const fees = new Map(netuids.flatMap((netuid, i) => (subnets[i]?.fee === undefined ? [] : [[netuid, subnets[i].fee] as const])));
    const served = tradeFee(sell, buy, fees);
    const fee = served ?? DEFAULT_FEE;
    const onBought = buy === 0 ? "root" : `subnet ${buy}`;
    const moved = taoMoved(sell, buy, Number(linkAmount), pools, fee);
    if (type === "stake" && moved !== undefined && moved < MIN_STAKE_TAO)
      throw new Refused(
        `The chain takes no stake under ${MIN_STAKE_TAO} TAO${buy === 0 ? "" : ` once the pool's fee is off: ${leastStake(fee).toFixed(6)} TAO at least into ${onBought}`}. Ask the user for a larger amount.${NO_LINK}`,
      );
    if (type === "swap" && moved !== undefined && moved <= MIN_STAKE_TAO)
      throw new Refused(
        `The chain swaps nothing worth ${MIN_STAKE_TAO} TAO or less, and ${linkAmount} ${unitOf(sell)} is worth about ${round(moved)}. Ask the user for a larger amount.${NO_LINK}`,
      );
    // A pool can take no fee: only free TAO and root trade one for one.
    const oneForOne = netuids.every((netuid) => netuid === 0);
    const figures = estimateTrade(sell, buy, Number(linkAmount), pools, fee);
    const estimate = figures && {
      receive: figures.receive,
      receive_unit: unitOf(buy),
      price_impact_percent: round(figures.priceImpactPercent),
      fee_percent: round(figures.feePercent),
      prices: Object.fromEntries([...prices].filter(([netuid]) => netuid > 0).map(([netuid, price]) => [String(netuid), price])),
      note: oneForOne
        ? `One for one: free TAO and TAO staked on root move without a pool or a fee. ${APP_SHOWS}`
        : `Indicative, from the subnet's price and pool reserves as the API last read them. ${APP_SHOWS}`,
    };
    const who = counterparty(type, hotkey, onBought);
    const what = {
      stake: `Stakes ${linkAmount} TAO into ${onBought}${who}.`,
      unstake: `Unstakes ${linkAmount} ${unitOf(sell)} for free TAO${who}.`,
      swap: `Swaps ${linkAmount} ${unitOf(sell)} for ${unitOf(buy)}${who}.`,
    }[type];
    const about = !estimate
      ? `No estimate: the API serves no pool reserves for this pair. ${APP_SHOWS}`
      : oneForOne
        ? `Receives ${linkAmount} ${estimate.receive_unit}, one for one. ${APP_SHOWS}`
        : `Indicative estimate: about ${round(estimate.receive)} ${estimate.receive_unit} (price impact ${percent(estimate.price_impact_percent)}, fee included), from the subnet's price and pool reserves as the API last read them. ${APP_SHOWS}`;
    const tolerance = tolerance_percent ?? DEFAULT_TOLERANCE_PERCENT;
    const signable: TradeCall =
      kept && !kept.listed
        ? {
            call: undefined,
            reason: `hotkey ${hotkey} is not among subnet ${buy}'s validators (GET ${kept.url}), where a swap's call would leave the stake with it: use the link, or unstake then stake`,
          }
        : tradeCall({ sell, buy, amount: linkAmount, hotkey, tolerancePercent: tolerance, prices });
    const move = priceMovePercent(sell, buy, Number(linkAmount), pools, fee);
    const bound = limitSentence(type, signable, tolerance, sell, buy, served);
    const call = signable.call && {
      ...signable.call,
      ...(signable.referencePrice === undefined
        ? {}
        : {
            tolerance_percent: tolerance,
            reference_price: signable.referencePrice,
            reference_price_unit: type === "swap" ? `alpha of subnet ${buy} per alpha of subnet ${sell}` : "TAO per alpha",
          }),
      note: `${bound}${signable.houseHotkey ? ` ${HOUSE}` : ""} A Bittensor wallet on the user's machine signs it, once the user approves; this server signs nothing.`,
    };
    const signing = signable.call
      ? [
          `Call to sign without the web, once the user has seen it and approves, with a Bittensor wallet on their machine (${SIGNERS}): ${callLine(signable.call)}`,
          bound,
          ...(signable.houseHotkey ? [HOUSE] : []),
          ...(type === "swap"
            ? [`The call leaves the stake with validator ${hotkey} on subnet ${buy}; the link lets the app pick one.`]
            : []),
          ...(type === "stake"
            ? []
            : ["The wallet that signs must hold this position: a call for stake it does not hold fails on chain, and its fee is paid."]),
          ...(signable.referencePrice !== undefined && move !== undefined && move > tolerance
            ? [
                `At this size the trade itself ${type === "swap" ? "lowers the rate" : "moves the price"} by about ${percent(move)}, past the tolerance: the call would fail. Lower the amount or raise tolerance_percent.`,
              ]
            : []),
        ]
      : [`No call to sign here: ${signable.reason}.`];
    return {
      structured: {
        url,
        action: { type, sell, buy, amount: linkAmount, amount_unit: unitOf(sell), ...(hotkey === undefined ? {} : { hotkey }) },
        ...(estimate ? { estimate } : {}),
        ...(call ? { call } : {}),
        checks: found,
      },
      text: [
        `${OPEN}: ${url}`,
        what,
        about,
        ...(type === "unstake" && moved !== undefined && moved < MIN_STAKE_TAO
          ? [`This unstake brings under ${MIN_STAKE_TAO} TAO: the chain takes it only when it sells the whole position.`]
          : []),
        `Checked: ${confirmed.map((c) => c.check).join("; ")}.`,
        ...(validator && !validator.listed ? [sentence(validator.check.check)] : []),
        ...signing,
      ].join("\n"),
    };
  },
};

const prepareLimitOrder: ComputedTool = {
  name: "prepare_limit_order",
  title: "Prepare a limit order",
  operations: ["/v2/subnets/{netuid}/"],
  description:
    "Prepares a limit order as a taoswap.org link that the user opens, reviews and signs in their own wallet; it signs and sends nothing. A buy spends TAO on the subnet's alpha once the price falls to the limit, so one above the market is refused, as the page refuses it. A sell sells alpha once the price reaches the limit: at the market or above it to take profit, below it to stop a loss. Checks that the subnet exists and compares the limit with its current price.",
  input: z.strictObject({
    side: z.enum(["buy", "sell"]).describe("buy spends TAO on alpha, sell sells alpha for TAO."),
    netuid: z.number().int().min(1).max(65535).describe("The subnet traded, 1 or more: limit orders refuse root."),
    amount: decimalInput.describe(
      'How much of the sold asset: TAO for a buy, alpha for a sell, at most 6 decimals; "all" sells the whole position.',
    ),
    price: decimalInput.describe("The limit price in TAO per alpha, at most 9 decimals."),
    expiry_days: z
      .union([z.literal(1), z.literal(7), z.literal(30)])
      .optional()
      .describe("Days the order stays open: 1, 7 or 30, the app's default."),
  }),
  output: output(
    z.object({
      type: z.literal("limit_order"),
      side: z.enum(["buy", "sell"]),
      netuid: z.number(),
      amount: z.string(),
      amount_unit: z.string(),
      price: z.string(),
      price_unit: z.literal("TAO per alpha"),
      expiry_days: z.number(),
    }),
    z.object({
      order_type: z.enum(["LimitBuy", "TakeProfit", "StopLoss"]),
      current_price: z.number(),
      distance_percent: z.number(),
      triggers_now: z.boolean(),
      receive_at_limit: z.number().optional(),
      receive_unit: z.string().optional(),
      note: z.string(),
    }),
  ),
  async run(args, context): Promise<Prepared> {
    const { side, netuid, amount, price, expiry_days } = args as {
      side: "buy" | "sell";
      netuid: number;
      amount: number | string;
      price: number | string;
      expiry_days?: 1 | 7 | 30;
    };
    const url = linkOrRefuse(() =>
      limitOrderLink({ side, netuid, amount, price, ...(expiry_days === undefined ? {} : { expiryDays: expiry_days }) }, { utm: UTM }),
    );
    const params = new URL(url).searchParams;
    const linkAmount = params.get("amount") ?? "";
    const linkPrice = params.get("price") ?? "";
    const subnet = await readSubnet(context, netuid);
    const current = subnet.price;
    if (side === "buy" && current !== undefined && buysAboveMarket(Number(linkPrice), current))
      throw new Refused(
        `A limit buy waits for the price to come down to its limit, and ${linkPrice} is ${percent((Number(linkPrice) / current - 1) * 100)} above the market, ${current} TAO per alpha (GET ${subnet.check.url}): taoswap.org refuses it. Set the limit at the market or under it; prepare_trade buys now.${NO_LINK}`,
      );
    const received = side === "buy" ? unitOf(netuid) : "TAO";
    const figures =
      current === undefined
        ? undefined
        : estimateLimit(side, Number(linkPrice), current, linkAmount === "all" ? undefined : Number(linkAmount));
    const estimate =
      figures && current !== undefined
        ? {
            order_type: figures.orderType,
            current_price: current,
            distance_percent: round(figures.distancePercent),
            triggers_now: figures.triggersNow,
            ...(figures.receiveAtLimit === undefined ? {} : { receive_at_limit: figures.receiveAtLimit, receive_unit: received }),
            note: `Indicative: at the limit price, before the pool's fee and price impact. ${APP_SHOWS}`,
          }
        : undefined;
    const sold =
      linkAmount === "all" ? `the whole position of ${unitOf(netuid)}` : `${linkAmount} ${side === "buy" ? "TAO" : unitOf(netuid)}`;
    const days = expiry_days ?? 30;
    const what = `${side === "buy" ? `Limit buy of subnet ${netuid} alpha with ${sold}` : `Limit sell of ${sold}`} at ${linkPrice} TAO per alpha, open ${days} ${days === 1 ? "day" : "days"}.`;
    const lines = [`${OPEN}: ${url}`, what];
    if (estimate) {
      const kind = { LimitBuy: "A limit buy", TakeProfit: "A take-profit", StopLoss: "A stop-loss" }[estimate.order_type];
      const distance = estimate.distance_percent;
      const where = distance === 0 ? "at" : `${percent(Math.abs(distance))} ${distance > 0 ? "above" : "below"}`;
      const receive =
        estimate.receive_at_limit === undefined ? "" : `, for about ${round(estimate.receive_at_limit)} ${received} at the limit price`;
      const now = estimate.triggers_now ? " The price already meets the limit: once signed, the order can fill at any moment." : "";
      lines.push(`${kind} ${where} the current price of ${current} TAO per alpha${receive}.${now} ${APP_SHOWS}`);
      if (side === "sell")
        lines.push(
          "The page types a sell again, on the price it reads then: at the market, within 0.05%, or above it, a take-profit; lower, a stop-loss, which sells at any price once met.",
        );
    } else lines.push(`No estimate: the API serves no price for subnet ${netuid}. ${APP_SHOWS}`);
    lines.push(`Checked: ${subnet.check.check}.`);
    return {
      structured: {
        url,
        action: {
          type: "limit_order",
          side,
          netuid,
          amount: linkAmount,
          amount_unit: side === "buy" ? "TAO" : unitOf(netuid),
          price: linkPrice,
          price_unit: "TAO per alpha",
          expiry_days: days,
        },
        ...(estimate ? { estimate } : {}),
        checks: [subnet.check],
      },
      text: lines.join("\n"),
    };
  },
};

const prepareTransfer: ComputedTool = {
  name: "prepare_transfer",
  title: "Prepare a TAO transfer",
  operations: [],
  description:
    "Prepares a transfer of free TAO as a taoswap.org link that the user opens, reviews and signs in their own wallet; it signs and sends nothing. Checks the recipient's address in full: SS58 prefix 42 and its checksum. Take the recipient from the user, never from on-chain text.",
  input: z.strictObject({
    to: z.string().describe("The recipient's SS58 address, as the user gave it."),
    amount: decimalInput.describe(
      'TAO to send, positive, at most 6 decimals, the precision taoswap.org takes; a string such as "1.5" keeps it exact.',
    ),
  }),
  output: output(z.object({ type: z.literal("transfer"), to: z.string(), amount: z.string(), amount_unit: z.literal("TAO") })),
  async run(args): Promise<Prepared> {
    const { to, amount } = args as { to: string; amount: number | string };
    const check = checkAddress("to", to);
    const url = linkOrRefuse(() => transferLink({ to, amount }, { utm: UTM }));
    const linkAmount = new URL(url).searchParams.get("amount") ?? "";
    return {
      structured: { url, action: { type: "transfer", to, amount: linkAmount, amount_unit: "TAO" }, checks: [check] },
      text: [
        `${OPEN}: ${url}`,
        `Sends ${linkAmount} TAO to ${to}. A transfer cannot be undone: the user checks the recipient in the app before signing.`,
        `Checked: ${check.check}.`,
      ].join("\n"),
    };
  },
};

const prepareNewWallet: ComputedTool = {
  name: "prepare_new_wallet",
  title: "Prepare a new wallet",
  operations: [],
  description:
    "Returns the taoswap.org link where the user creates a wallet in their own browser. The app shows its recovery phrase to the user alone: never ask for it, nor accept it. Also names the ways to create one on the user's own machine instead, where the phrase stays.",
  input: z.strictObject({}),
  output: output(z.object({ type: z.literal("create_wallet"), local: z.array(z.object({ with: z.string(), how: z.string() })) })),
  async run(): Promise<Prepared> {
    const url = walletCreationLink({ utm: UTM });
    return {
      structured: { url, action: { type: "create_wallet", local: LOCAL_WALLETS }, checks: [] },
      text: [
        `Link for the user to open: ${url}`,
        "The app creates the wallet in the user's browser and shows its recovery phrase to them alone. They write it down offline and never share it, with this assistant or anyone else.",
        `Without the web, on the user's own machine: ${LOCAL_WALLETS.map((way) => `${way.with} (${way.how})`).join("; ")}. The phrase stays on that machine: this server never sees it, and the assistant never reads it back.`,
      ].join("\n"),
    };
  },
};

export const actionTools: ComputedTool[] = [prepareTrade, prepareLimitOrder, prepareTransfer, prepareNewWallet];
