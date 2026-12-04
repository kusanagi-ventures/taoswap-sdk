/** taoswap.org links that open an action for the user to review and sign in their own wallet: nothing here signs or sends anything. */

export const DEFAULT_APP_URL = "https://taoswap.org";
/** The expiries, in days, that the app offers a limit order; it opens on 30 when the link names none. */
export const LIMIT_ORDER_EXPIRY_DAYS = [1, 7, 30] as const;

export interface Utm {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
}

export interface LinkOptions {
  /** The app's origin, https://taoswap.org by default. */
  appUrl?: string;
  /** Written as `utm_source`, `utm_medium` and so on, so the app can count where its visitors come from. */
  utm?: Utm;
}

export interface TradeLinkParams {
  /** `"tao"` for free TAO, or the netuid whose alpha is sold: 0 is root, which the link writes `root`, the app's own form. */
  sell: "tao" | number;
  /** `"tao"` for free TAO, or the netuid whose alpha is bought: 0 is root, written `root`. */
  buy: "tao" | number;
  /** In the sold asset: TAO when selling `"tao"`, else alpha of the sold subnet. 6 decimals at most, the app's input precision. */
  amount: number | string;
  /**
   * The validator to stake to, or the one whose position is sold: on a swap between subnets, the position on `sell`, and the app picks
   * the validator on `buy`. Without it, the app picks its preferred validator or the largest position.
   */
  hotkey?: string;
}

export interface LimitOrderLinkParams {
  side: "buy" | "sell";
  /** The subnet traded, 1 or more: the limit orders refuse root. */
  netuid: number;
  /** TAO for a buy, alpha for a sell, 6 decimals at most; `"all"` sells the whole position. */
  amount?: number | string;
  /** The amount in US dollars instead, 2 decimals at most, converted when the order is signed. */
  usd?: number | string;
  /** In TAO per alpha, 9 decimals at most. */
  price?: number | string;
  expiryDays?: (typeof LIMIT_ORDER_EXPIRY_DAYS)[number];
}

export interface TransferLinkParams {
  /** The recipient's SS58 address. */
  to: string;
  /** In TAO, 6 decimals at most, the app's input precision. */
  amount: number | string;
}

const UTM_KEYS = ["source", "medium", "campaign", "term", "content"] as const;
// Prefix 42 and a 32-byte account always encode to 48 characters starting with 5. The checksum needs blake2b, which browsers lack.
const ADDRESS_SHAPE = /^5[1-9A-HJ-NP-Za-km-z]{47}$/;

/** A stake (`sell: "tao"`), an unstake (`buy: "tao"`) or a swap between two subnets, prefilled on the app's swap page. */
export function tradeLink(trade: TradeLinkParams, options: LinkOptions = {}): string {
  const sell = asset("sell", trade.sell);
  const buy = asset("buy", trade.buy);
  if (sell === buy) throw new TypeError(`sell and buy are both ${sell}: a trade needs two different assets`);
  const params: [string, string][] = [
    ["sell", sell],
    ["buy", buy],
    ["amount", decimal("amount", trade.amount, 6)],
  ];
  if (trade.hotkey !== undefined) params.push(["hotkey", address("hotkey", trade.hotkey)]);
  return link(options, "/", params);
}

/** A limit order prefilled on the app's limit page, the same link the page writes for itself. */
export function limitOrderLink(order: LimitOrderLinkParams, options: LinkOptions = {}): string {
  if (order.side !== "buy" && order.side !== "sell") throw new TypeError(`side must be "buy" or "sell": got ${shown(order.side)}`);
  const netuid = order.netuid;
  if (!Number.isInteger(netuid) || netuid < 1 || netuid > 65535)
    throw new TypeError(`netuid must be a subnet from 1 to 65535, as limit orders refuse root: got ${shown(netuid)}`);
  const params: [string, string][] = [[order.side, String(netuid)]];
  if (order.amount !== undefined && order.usd !== undefined) throw new TypeError("pass amount or usd, not both");
  if (order.amount === "all") {
    if (order.side !== "sell") throw new TypeError('amount "all" sells a whole position, so it needs side "sell"');
    params.push(["amount", "all"]);
  } else if (order.amount !== undefined) params.push(["amount", decimal("amount", order.amount, 6)]);
  else if (order.usd !== undefined) params.push(["usd", decimal("usd", order.usd, 2)]);
  if (order.price !== undefined) params.push(["price", decimal("price", order.price, 9)]);
  if (order.expiryDays !== undefined) {
    if (!(LIMIT_ORDER_EXPIRY_DAYS as readonly number[]).includes(order.expiryDays))
      throw new TypeError(`expiryDays must be 1, 7 or 30: got ${shown(order.expiryDays)}`);
    params.push(["expiry", String(order.expiryDays)]);
  }
  return link(options, "/swap/limit", params);
}

/** A TAO transfer prefilled on the app's send page. */
export function transferLink(transfer: TransferLinkParams, options: LinkOptions = {}): string {
  return link(options, "/send", [
    ["to", address("to", transfer.to)],
    ["amount", decimal("amount", transfer.amount, 6)],
  ]);
}

/** The app's page that creates a wallet in the user's browser. */
export function walletCreationLink(options: LinkOptions = {}): string {
  return link(options, "/wallet/create", []);
}

function link(options: LinkOptions, path: string, params: [string, string][]): string {
  const url = new URL(path, origin(options.appUrl ?? DEFAULT_APP_URL));
  for (const [name, value] of params) url.searchParams.set(name, value);
  for (const key of UTM_KEYS) {
    const value: unknown = options.utm?.[key];
    if (value === undefined || value === "") continue;
    if (typeof value !== "string") throw new TypeError(`utm.${key} must be a string: got ${shown(value)}`);
    url.searchParams.set(`utm_${key}`, value);
  }
  return url.toString();
}

function origin(appUrl: string): string {
  let url: URL | undefined;
  try {
    url = new URL(appUrl);
  } catch {
    url = undefined;
  }
  const bare = url && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
  if (!url || !bare || (url.protocol !== "https:" && url.protocol !== "http:"))
    throw new TypeError(`appUrl must be an http or https origin such as https://taoswap.org: got ${shown(appUrl)}`);
  return url.origin;
}

function asset(name: string, value: unknown): string {
  if (value === "tao") return value;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535) return value === 0 ? "root" : String(value);
  throw new TypeError(`${name} must be "tao" or a netuid from 0 to 65535: got ${shown(value)}`);
}

function address(name: string, value: unknown): string {
  if (typeof value === "string" && ADDRESS_SHAPE.test(value)) return value;
  throw new TypeError(`${name} must be a Bittensor SS58 address, 48 base58 characters starting with 5: got ${shown(value)}`);
}

/** The amount as a plain decimal, without leading or trailing zeros; refused unless positive, finite and within `places` decimals. */
function decimal(name: string, value: unknown, places: number): string {
  const text = typeof value === "number" ? plain(value) : typeof value === "string" ? value : undefined;
  const match = text === undefined ? null : /^(\d+)(?:\.(\d+))?$/.exec(text);
  const whole = (match?.[1] ?? "").replace(/^0+(?=\d)/, "");
  const fraction = withoutTrailingZeros(match?.[2] ?? "");
  if (!match || /^0*$/.test(whole + fraction) || fraction.length > places)
    throw new TypeError(`${name} must be a positive decimal with at most ${places} decimals, such as "1.5": got ${shown(value)}`);
  return fraction ? `${whole}.${fraction}` : whole;
}

function withoutTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  return digits.slice(0, end);
}

/** The shortest decimal that reads back as `value`, written out where String() would use an exponent. */
function plain(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined;
  const text = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const [, sign = "", lead = "", rest = "", exponent = "0"] = match;
  const digits = lead + rest;
  const point = 1 + Number(exponent);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

function shown(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}
