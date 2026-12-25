import { type Taoswap, TaoswapError } from "taoswap";
import type { z } from "zod";
import type { ApiOperation, OpenApiDocument } from "./catalog.ts";
import { servedFee } from "./estimate.ts";
import type { GlossaryEntry } from "./explain.ts";
import type { Bar } from "./formula.ts";

/** What a computed tool reads: the API through the client, and the copies the server ships. */
export interface ToolContext {
  client: Taoswap;
  /** Aborted once the caller gives up. */
  signal: AbortSignal;
  schema: OpenApiDocument;
  operations: ApiOperation[];
  glossary: () => GlossaryEntry[];
  /** Longest text an answer may carry, as the operator set it. */
  maxChars: number;
}

/** The part of it that a read of the API takes. */
export type Reads = Pick<ToolContext, "client" | "signal">;

/** A tool that works its answer out here, from what it reads, where a named tool hands over an answer of the API. */
export interface ComputedTool {
  name: string;
  title: string;
  description: string;
  /** The operations of openapi/manifest.json that the tool reads. */
  operations: string[];
  input: z.ZodObject;
  output: z.ZodObject;
  run(args: Record<string, unknown>, context: ToolContext): Promise<{ structured: Record<string, unknown>; text: string }>;
}

/** A request the tool cannot meet: it answers with the reason, as an error the model can act on. */
export class Refused extends Error {
  override readonly name = "Refused";
}

const MINUTE = 60;
export const DAY = 86_400;

export const RESOLUTIONS = ["1", "5", "15", "30", "60", "240", "D", "W"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

/** Candle widths as the API writes them, in seconds and in words. */
export const WIDTHS: Record<Resolution, { seconds: number; name: string }> = {
  "1": { seconds: MINUTE, name: "1-minute" },
  "5": { seconds: 5 * MINUTE, name: "5-minute" },
  "15": { seconds: 15 * MINUTE, name: "15-minute" },
  "30": { seconds: 30 * MINUTE, name: "30-minute" },
  "60": { seconds: 60 * MINUTE, name: "1-hour" },
  "240": { seconds: 240 * MINUTE, name: "4-hour" },
  D: { seconds: DAY, name: "daily" },
  W: { seconds: 7 * DAY, name: "weekly" },
};

/** `2026-12-18 13:00 UTC`, without the hour for a whole day. */
export const stamp = (seconds: number, day = false): string => {
  const iso = new Date(seconds * 1000).toISOString();
  return day ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, seconds % MINUTE === 0 ? 16 : 19)} UTC`;
};

export const signed = (percent: number): string =>
  `${percent < 0 ? "-" : "+"}${Math.abs(percent).toFixed(Math.abs(percent) < 10 ? 2 : 1)}%`;

/** An amount as a text says it: the structured answer holds the exact one. */
export const amount = (value: number): string =>
  value.toLocaleString("en-US", value < 1 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: value >= 100 ? 0 : 2 });

/** Six significant figures, for a percent, or for an amount or a price in a text. */
export const round = (value: number): number => Number(value.toPrecision(6));

/** How many rows of a list an answer has room for: `most`, unless the operator set a short one. */
export const rowsWithin = (maxChars: number, most: number): number => Math.max(1, Math.min(most, Math.floor(maxChars / 1500)));

/** What a subnet is now, without its long lists. */
export const SUBNET_QUERY = { omit: "neurons,conviction,hyperparameters" };

/** `read`, a subnet's 404 turned into a refusal that ends on `consequence`. */
export async function refusingMissingSubnet<T>(netuid: number, url: string, read: () => Promise<T>, consequence = ""): Promise<T> {
  try {
    return await read();
  } catch (caught) {
    if (caught instanceof TaoswapError && caught.status === 404)
      throw new Refused(`Subnet ${netuid} does not exist: GET ${url} answered 404.${consequence}`);
    throw caught;
  }
}

/** Stops at an answer that is not about the subnet asked, whose figures would pass for that subnet's; it ends on `consequence`. */
export function ensureAbout(netuid: number, answered: unknown, url: string, consequence = ""): void {
  if (answered === netuid) return;
  const about = typeof answered === "number" ? `subnet ${answered}` : "no subnet it names";
  throw new Refused(`GET ${url} answered about ${about}, not subnet ${netuid}: nothing is read from it.${consequence}`);
}

export interface Candle extends Bar {
  /** Its start, in UNIX seconds. */
  time: number;
}

/**
 * A subnet's own candles, oldest first. A netuid changes hands and the API serves its whole history, where earlier candles price
 * another token: those that start before the subnet registered are left out, and `registered` says when it did. `fee` is what its pool
 * takes, undefined when the API has read none.
 */
export async function readCandles(
  { client, signal }: Reads,
  query: { netuid: number; resolution: Resolution; limit: number; from?: string; to?: string },
  consequence = "",
): Promise<{ url: string; candles: Candle[]; registered: number | undefined; fee: number | undefined }> {
  const { netuid, resolution } = query;
  const url = client.url("/subnet-price-history/", query);
  const subnet = client.url(`/v2/subnets/${netuid}/`, SUBNET_QUERY);
  const [answer, row] = await Promise.all([
    client.get("/subnet-price-history/", { query, signal }),
    refusingMissingSubnet(netuid, subnet, () => client.get("/v2/subnets/{netuid}/", { path: { netuid }, query: SUBNET_QUERY, signal })),
  ]);
  ensureAbout(netuid, row.id, subnet, consequence);
  ensureAbout(netuid, answer.netuid, url, consequence);
  if (answer.resolution !== resolution)
    throw new Refused(
      `GET ${url} answered candles of width ${JSON.stringify(answer.resolution)}, not "${resolution}": nothing is read from them.${consequence}`,
    );
  const since = row.registered_at ? Math.floor(Date.parse(row.registered_at) / 1000) : Number.NEGATIVE_INFINITY;
  const whole = answer.results.filter((candle) => candle.open > 0 && candle.close > 0);
  const candles = whole.filter((candle) => candle.time >= since);
  return { url, candles, registered: candles.length < whole.length ? since : undefined, fee: servedFee(row.swap_fee_rate) };
}

/** How long after its end a candle can still change, in seconds: the API indexes a block within about a minute. */
const SETTLES_AFTER = 120;

/** A history without its last candle while that one can still change. A bucket without a price has no candle, so the last can be over. */
export function wholeCandles(candles: Candle[], resolution: Resolution, now: number): Candle[] {
  const last = candles.at(-1);
  return last && last.time + WIDTHS[resolution].seconds + SETTLES_AFTER > now ? candles.slice(0, -1) : candles;
}

/** Why a history starts where it does. */
export const cutAt = (netuid: number, registered: number): string =>
  `Subnet ${netuid} registered on ${stamp(registered)}: earlier candles are left out, since they can price another token, that of the subnet which held the number before.`;
