import type { Taoswap } from "taoswap";
import type { z } from "zod";
import type { ApiOperation, OpenApiDocument } from "./catalog.ts";
import type { GlossaryEntry } from "./explain.ts";

/** What a computed tool reads: the API through the client, and the copies the server ships. */
export interface ToolContext {
  client: Taoswap;
  /** Aborted once the caller gives up. */
  signal: AbortSignal;
  schema: OpenApiDocument;
  operations: ApiOperation[];
  glossary: () => GlossaryEntry[];
}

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

/** `2026-12-18 13:00 UTC`, without the hour for a whole day. */
export const stamp = (seconds: number, day = false): string => {
  const iso = new Date(seconds * 1000).toISOString();
  return day ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, seconds % MINUTE === 0 ? 16 : 19)} UTC`;
};

export const signed = (percent: number): string =>
  `${percent < 0 ? "-" : "+"}${Math.abs(percent).toFixed(Math.abs(percent) < 10 ? 2 : 1)}%`;

export const amount = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: value >= 100 ? 0 : 2 });

/** Six significant figures, past which a price or a share says nothing. */
export const round = (value: number): number => Number(value.toPrecision(6));
