import type { QueryValue } from "taoswap";
import { z } from "zod";
import type { ApiOperation } from "./catalog.ts";
import { findList, type ShapeOptions } from "./shape.ts";
import { wrongAddress } from "./ss58.ts";

/** What a curated tool asks of the API, and how its answer is shaped before it reaches the model. */
export interface ToolCall {
  path: string;
  query: Record<string, QueryValue>;
  shape?: ShapeOptions;
  /** What to say above an answer that can leave out a part of what was asked. */
  partial?: (data: unknown) => string | undefined;
}

export interface CuratedTool {
  name: string;
  title: string;
  description: string;
  /** The operation template the tool calls, one of openapi/manifest.json. */
  operation: string;
  input: z.ZodObject;
  /** The API sorts on its default column when `sort_dir` comes alone, so the tool takes it without `sort_by`. */
  sortDirAlone?: boolean;
  /** How to ask for a smaller answer, when the tool's own arguments do not say it. */
  narrow?: string;
  call(args: Record<string, unknown>): ToolCall;
}

function define<S extends z.ZodObject>(
  tool: Omit<CuratedTool, "input" | "call"> & { input: S; call(args: z.infer<S>): ToolCall },
): CuratedTool {
  return tool as unknown as CuratedTool;
}

const netuid = z.number().int().min(0).describe("Subnet netuid; 0 is root.");
/** An account's address, checked here: what is none leaves in no URL, where the API would answer it with an empty list. */
const address = (description: string) =>
  z
    .string()
    .trim()
    .superRefine((value, context) => {
      const message = wrongAddress(value);
      if (message) context.addIssue({ code: "custom", message });
    })
    .describe(description);
const coldkey = address("Coldkey SS58 address (starts with 5).");
const validatorKey = address("Validator hotkey SS58 address, its coldkey, or a coldkey it was swapped from.");
const days = (description: string) =>
  z
    .union([z.number().int().min(1).max(730), z.literal("all")])
    .optional()
    .describe(description);
const sortDir = z.enum(["asc", "desc"]).optional().describe("Sort direction, desc by default.");
/** The longest `fields` and `sort_by`: every name of the widest row, /v2/subnets/, takes 2,900 characters. */
export const FIELDS_LENGTH = 4_000;
export const FIELD_LENGTH = 200;
const fields = (defaults: string) =>
  z
    .string()
    .max(FIELDS_LENGTH)
    .optional()
    .describe(
      `Comma-separated fields kept on each row, dotted paths allowed (identity.name); "*" keeps every field. Default: ${defaults}.`,
    );
/** The fields of one list of an answer, whole where the answer fits: those asked by name always come. */
const listFields = (list: string, spare: string) =>
  z
    .string()
    .max(FIELDS_LENGTH)
    .optional()
    .describe(
      `Comma-separated fields kept on each row of \`${list}\`, dotted paths allowed; "*" keeps every field. Default: every field, or ${spare} where the answer would be too long.`,
    );
/** `list` with the fields asked by name, which are not spared, or whole and spared with the other blocks. */
const listOf = (list: string, asked: string | undefined, spare: Record<string, string>): ShapeOptions => {
  if (asked === undefined) return { spare };
  const { [list]: _, ...others } = spare;
  return { listKey: list, fields: asked, spare: others };
};
const maxItems = (defaults: string) =>
  z.number().int().min(1).max(5000).optional().describe(`Rows returned at most. Default: ${defaults}.`);
const date = (what: string) => z.string().optional().describe(`${what}: YYYY-MM-DD or an ISO instant.`);
const page = (description: string) => z.number().int().min(1).optional().describe(description);
const pageSize = (max: number, description: string) => z.number().int().min(1).max(max).optional().describe(description);
const mechid = (description: string) => z.number().int().min(0).optional().describe(description);
/** The candles a window gives without a limit, which the API alone would stop at 260 to 720, by width. */
const WINDOW_CANDLES = 1000;
/** The rows a tool asks for by default, unless the caller bounded the window itself. */
const recent = <T>(given: T | undefined, bounded: unknown, fallback: number): T | number | undefined =>
  given ?? (bounded ? undefined : fallback);

/** The operation's own enum, read from the schema copy so the tools follow the API. */
function choices(operations: ApiOperation[], path: string, name: string) {
  const values = operations.find((o) => o.path === path)?.parameters.find((p) => p.name === name)?.enum;
  return values && values.length > 0 ? z.enum(values as [string, ...string[]]) : z.string();
}

const omitAllBut = (all: string[], include: string | undefined) => {
  const wanted = new Set((include ?? "").split(",").map((s) => s.trim()));
  const omit = all.filter((block) => !wanted.has(block));
  return omit.length > 0 ? omit.join(",") : undefined;
};

export const SUBNET_FIELDS = "id,name,symbol,price,price_evolution_h_24,market_cap,emission_percent,volume_24h";
export const VALIDATOR_FIELDS =
  "validator_hotkey,validator_coldkey,identity.name,take,apy_7d,apy_30d,apy_7d_alpha,total_stake,total_stake_root,total_stake_alpha,dominance,count_delegators";
/** A validator on every subnet, with the hotkeys of others it lends stake to, fits with these: whole, the parents fill the answer. */
export const VALIDATOR_SPARE = { monitoring: "subnet_id,ownership,stake,apy_7d,health", stakes: "subnet_id,stake" };
const PNL_SPARE = {
  subnets: "netuid,apy.tao,pnl.realized.tao.wac,pnl.unrealized.tao.wac",
  previous_occupants: "netuid,dissolved_at,pnl.realized.tao.wac",
};
/** What each subnet held was worth 1, 7 and 30 days ago, which a longer window of `results` says too. */
export const BALANCE_SPARE = { subnet_value_change: null };

const built = new WeakMap<ApiOperation[], CuratedTool[]>();

/** The named tools over `operations`, built once for each list of them: a server over HTTP builds itself anew for each request. */
export function curatedTools(operations: ApiOperation[]): CuratedTool[] {
  const tools = built.get(operations) ?? buildTools(operations);
  built.set(operations, tools);
  return tools;
}

function buildTools(operations: ApiOperation[]): CuratedTool[] {
  const subnetFields = SUBNET_FIELDS;
  const validatorFields = VALIDATOR_FIELDS;
  const neuronFields = "uid,hotkey,coldkey,type,stake,vtrust,incentive,dividends,emission,daily_rewards";
  const balanceFields = "date,snapshot_at,total_tao,total_usd,free,reserved,staked_tao,staked_alpha_in_tao,root_rewards,lending_in_tao";
  const subnetHistoryFields =
    "date,emission_value_tao,emission_ema_percent,tao_in_pool,alpha_in_pool,moving_price,market_cap,holders_count,top10_share,nakamoto_coefficient,alpha_burned_day";

  return [
    define({
      name: "list_subnets",
      title: "List subnets",
      operation: "/v2/subnets/",
      description:
        "Every Bittensor subnet, root (netuid 0) included, from GET /v2/subnets/: alpha price in TAO per alpha, market cap in TAO, emission share in percent, 24h volume in TAO. Rows are large (about 90 fields), so this tool keeps a short field list unless `fields` asks for more, such as flow_rank, flow_gate_off_percent and flow_gate_on_percent for TaoFlow v2 (the emission share without and with its Flow Gate); the netuid is `id`. Root is a row too, priced at 1 with its TAO stake as market cap. Sorting and cutting happen here, on the whole list the API answers.",
      input: z.strictObject({
        fields: fields(subnetFields),
        sort_by: z
          .string()
          .max(FIELD_LENGTH)
          .optional()
          .describe("Row field to sort on here, such as market_cap, emission_percent or volume_24h."),
        sort_dir: sortDir,
        max_items: maxItems("every subnet"),
      }),
      call: (a) => ({
        path: "/v2/subnets/",
        query: {},
        shape: {
          listKey: "results",
          fields: a.fields,
          defaultFields: subnetFields,
          sortBy: a.sort_by,
          sortDir: a.sort_dir,
          maxItems: a.max_items,
        },
      }),
    }),
    define({
      name: "get_subnet",
      title: "Get one subnet",
      operation: "/v2/subnets/{netuid}/",
      narrow: "include fewer blocks, and read the neurons with get_metagraph, which takes fields and max_items",
      description:
        "One subnet by netuid from GET /v2/subnets/{netuid}/: identity, owner, price (TAO per alpha), market cap and FDV (TAO), emission, TaoFlow v2's credited flow and rank, pool reserves, burn, holders and deregistration risk. Hyperparameters and conviction locks come only when `include` names them. For its neurons use get_metagraph, which sorts, cuts and projects them; include=neurons returns every neuron whole, which the answer size cap cuts on a large subnet.",
      input: z.strictObject({
        netuid,
        include: z.string().optional().describe("Comma-separated blocks to add: hyperparameters, conviction, neurons."),
        mechid: mechid("With include=neurons, the mechanism whose neurons to read, 0 by default."),
      }),
      call: (a) => ({
        path: `/v2/subnets/${a.netuid}/`,
        query: { omit: omitAllBut(["neurons", "conviction", "hyperparameters"], a.include), mechid: a.mechid },
      }),
    }),
    define({
      name: "get_subnet_candles",
      title: "Subnet price candles",
      operation: "/subnet-price-history/",
      description:
        "OHLCV candles of one subnet's alpha price from GET /subnet-price-history/: open, high, low and close in TAO per alpha, volume in TAO, oldest first, each starting at `time` in UNIX seconds. Daily candles by default, the last 30; with from, the first ones from it. With from or to and no limit, 1,000 candles at most: pass limit, up to 10,000, for a longer window.",
      input: z.strictObject({
        netuid,
        resolution: choices(operations, "/subnet-price-history/", "resolution")
          .optional()
          .describe("Candle width in minutes (1, 5, 15, 30, 60, 240) or D, W. Default D."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10000)
          .optional()
          .describe(
            "Candles to return, the newest, or the oldest from `from` when it is given: 30 by default, 1,000 when from or to is given.",
          ),
        from: z.string().optional().describe("Lower bound: ISO date or datetime, or UNIX seconds."),
        to: z.string().optional().describe("Upper bound, same formats."),
      }),
      call: (a) => ({
        path: "/subnet-price-history/",
        query: {
          netuid: a.netuid,
          resolution: a.resolution ?? "D",
          limit: a.limit ?? (a.from || a.to ? WINDOW_CANDLES : 30),
          from: a.from,
          to: a.to,
        },
        shape: { listKey: "results", keepLast: a.from === undefined },
        partial: (data) =>
          a.from && a.limit === undefined && (findList(data, "results")?.items.length ?? 0) >= WINDOW_CANDLES
            ? "These are the first 1,000 candles of the window, which can hold more: pass limit, 10,000 at most, or a later from."
            : undefined,
      }),
    }),
    define({
      name: "get_subnet_history",
      title: "Subnet daily history",
      operation: "/v2/subnets/{netuid}/history/",
      description:
        "One subnet's history from GET /v2/subnets/{netuid}/history/, one row per UTC day, oldest first, from the day its current occupant registered: emissions in TAO per block, emission share in percent, pool reserves in TAO (tao_in_pool) and alpha (alpha_in_pool), moving price in TAO per alpha, market cap in TAO, holders and their concentration (top10_share and hhi_normalized, fractions from 0 to 1), burned alpha in alpha rao. Before dTAO most fields are null. The last 30 days here unless days or a date bound says otherwise. Rows are large (about 50 fields), so this tool keeps a short field list unless `fields` asks for more, such as flow_credited_tao and flow_gate_on_percent (TaoFlow v2, since 2026-12-18).",
      input: z.strictObject({
        netuid,
        days: days(
          "Days of history, 30 here by default, 730 at most; all returns every day since the subnet's current occupant registered. Ignored when date_from or date_to is given.",
        ),
        date_from: date("Inclusive first day"),
        date_to: date("Inclusive last day"),
        fields: fields(subnetHistoryFields),
      }),
      call: (a) => ({
        path: `/v2/subnets/${a.netuid}/history/`,
        query: { days: recent(a.days, a.date_from || a.date_to, 30), date_from: a.date_from, date_to: a.date_to },
        shape: { listKey: "results", fields: a.fields, defaultFields: subnetHistoryFields, keepLast: a.date_from === undefined },
      }),
    }),
    define({
      name: "get_tao_price",
      title: "TAO price history",
      operation: "/price-history/",
      description:
        "Daily TAO price in USD or EUR from GET /price-history/, the last price of each UTC day with its 24-hour volume, oldest first. Today's row keeps updating.",
      input: z.strictObject({
        currency: choices(operations, "/price-history/", "currency").optional().describe("usd (default) or eur."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .optional()
          .describe("Most recent days to return: 30 by default, every day of the window when date_from or date_to is given."),
        date_from: date("Inclusive first day"),
        date_to: date("Inclusive last day"),
      }),
      call: (a) => ({
        path: "/price-history/",
        query: {
          currency: a.currency,
          limit: recent(a.limit, a.date_from || a.date_to, 30),
          date_from: a.date_from,
          date_to: a.date_to,
        },
        shape: { listKey: "results", keepLast: true },
      }),
    }),
    define({
      name: "list_validators",
      title: "List validators",
      operation: "/v2/validators/",
      description:
        "Validators with at least 1,000 TAO delegated, from GET /v2/validators/, one row per coldkey: identity, take in percent, root yields (apr_*/apy_*) and alpha yields (*_alpha) in percent, stakes in TAO as decimal strings, delegator count. A yield earned on a small stake says little: read the root yields beside total_stake_root and the alpha yields beside total_stake_alpha. Total stake descending unless sort_by says otherwise; the API sorts, this tool cuts.",
      input: z.strictObject({
        sort_by: choices(operations, "/v2/validators/", "sort_by").optional().describe("Column the API sorts on, such as apy_30d or take."),
        sort_dir: sortDir,
        fields: fields(validatorFields),
        max_items: maxItems("25"),
      }),
      call: (a) => ({
        path: "/v2/validators/",
        query: { sort_by: a.sort_by, sort_dir: a.sort_dir },
        shape: { listKey: "results", fields: a.fields, defaultFields: validatorFields, maxItems: a.max_items ?? 25 },
      }),
    }),
    define({
      name: "get_validator",
      title: "Get one validator",
      operation: "/v2/validators/{hotkey}/",
      description:
        "One validator by hotkey (its coldkey, or a coldkey it was swapped from, resolves too) from GET /v2/validators/{hotkey}/: identity, take, root and alpha yields in percent, stakes in TAO as decimal strings, daily earnings in TAO, the coldkeys its wallet was swapped from (`previous_coldkeys`, newest first), its figures per subnet (`monitoring`) and stake per subnet (`stakes`), both with fewer fields where the validator is on many: `fields` names those of `monitoring` to keep. Its delegators and its daily history come only when `include` names them; get_validator_history reads that history on its own, with a window.",
      input: z.strictObject({
        hotkey: validatorKey,
        include: z
          .string()
          .optional()
          .describe("Comma-separated blocks to keep: monitoring, stakes, history, delegators. Default: monitoring,stakes."),
        fields: listFields("monitoring", VALIDATOR_SPARE.monitoring),
        page: page("Delegators page, from 1."),
        page_size: pageSize(500, "Delegators per page, 100 by default."),
      }),
      call: (a) => ({
        path: `/v2/validators/${encodeURIComponent(a.hotkey)}/`,
        query: {
          omit: omitAllBut(["monitoring", "stakes", "history", "delegators"], a.include ?? "monitoring,stakes"),
          page: a.page,
          page_size: a.page_size,
        },
        shape: listOf("monitoring", a.fields, VALIDATOR_SPARE),
      }),
    }),
    define({
      name: "get_validator_history",
      title: "Validator daily history",
      operation: "/v2/validators/{hotkey}/history/",
      description:
        "One validator's stake per UTC day, oldest first, from GET /v2/validators/{hotkey}/history/, every hotkey it owns added up: total, root and alpha stake in TAO, the alpha valued at spot price and, in the *_with_slippage fields, at what its holders would get selling it, with delegator and delegation counts. The path takes its hotkey, its coldkey or a coldkey it was swapped from. The last 30 days here unless days says otherwise; today's row holds live totals.",
      input: z.strictObject({
        hotkey: validatorKey,
        days: days("Days of history, 30 here by default, 730 at most; all returns every day with a snapshot."),
      }),
      call: (a) => ({
        path: `/v2/validators/${encodeURIComponent(a.hotkey)}/history/`,
        query: { days: a.days ?? 30 },
        shape: { listKey: "results", keepLast: true },
      }),
    }),
    define({
      name: "list_subnet_validators",
      title: "Validators of a subnet",
      operation: "/v2/subnets/{netuid}/validators/",
      sortDirAlone: true,
      description:
        "The validators of one subnet from GET /v2/subnets/{netuid}/validators/: stake weight in alpha, take and childkey take in percent, vtrust and dividends as fractions, yields of alpha staked there (apr_*/apy_* in percent) and 7-day returns in TAO. Stake descending by default; paged by the API.",
      input: z.strictObject({
        netuid,
        sort_by: choices(operations, "/v2/subnets/{netuid}/validators/", "sort_by")
          .optional()
          .describe("Column the API sorts on, such as apy_7d."),
        sort_dir: sortDir,
        page: page("Page, from 1."),
        page_size: pageSize(500, "Rows per page, 25 here by default."),
        mechid: mechid("Mechanism, 0 by default."),
      }),
      call: (a) => ({
        path: `/v2/subnets/${a.netuid}/validators/`,
        query: { sort_by: a.sort_by, sort_dir: a.sort_dir, page: a.page, page_size: a.page_size ?? 25, mechid: a.mechid },
      }),
    }),
    define({
      name: "get_metagraph",
      title: "Subnet metagraph",
      operation: "/metagraph/{netuid}/",
      description:
        "Every neuron of one subnet from GET /metagraph/{netuid}/, by uid: keys, role (owner, validator, miner), stake weight in alpha, vtrust, consensus, incentive and dividends as fractions, emission in alpha per epoch, daily rewards in TAO. The API answers the whole list; this tool sorts and cuts it.",
      input: z.strictObject({
        netuid,
        mechid: mechid("Mechanism, 0 by default."),
        fields: fields(neuronFields),
        sort_by: z
          .string()
          .max(FIELD_LENGTH)
          .optional()
          .describe("Neuron field to sort on here, such as stake, incentive or daily_rewards."),
        sort_dir: sortDir,
        max_items: maxItems("64"),
      }),
      call: (a) => ({
        path: `/metagraph/${a.netuid}/`,
        query: { mechid: a.mechid },
        shape: {
          listKey: "neurons",
          fields: a.fields,
          defaultFields: neuronFields,
          sortBy: a.sort_by,
          sortDir: a.sort_dir,
          maxItems: a.max_items ?? 64,
        },
      }),
    }),
    define({
      name: "get_portfolio",
      title: "Coldkey balance history",
      operation: "/portfolio-balance/",
      description:
        "One coldkey's balance per UTC day, oldest first, from GET /portfolio-balance/: free and reserved TAO, root stake, root rewards, alpha and open shorts and longs valued in TAO, as integers in rao (divide by 1e9), their total in USD too, with its rank and value change. `subnets` adds the holding per subnet.",
      input: z.strictObject({
        coldkey,
        days: z.number().int().min(1).max(730).optional().describe("Days of history, 30 here by default."),
        granularity: choices(operations, "/portfolio-balance/", "granularity")
          .optional()
          .describe("daily (default) or hourly, hourly within 90 days."),
        subnets: z.string().optional().describe("all, or comma-separated netuids, to add the per-subnet breakdown."),
        fields: fields(balanceFields),
      }),
      call: (a) => ({
        path: "/portfolio-balance/",
        query: { account: a.coldkey, days: a.days ?? 30, granularity: a.granularity, subnets: a.subnets },
        shape: {
          listKey: "results",
          fields: a.fields,
          defaultFields: a.subnets ? "*" : balanceFields,
          spare: BALANCE_SPARE,
          keepLast: true,
        },
      }),
    }),
    define({
      name: "get_portfolio_pnl",
      title: "Coldkey PnL and APY",
      operation: "/portfolio-pnl-apy/",
      description:
        "One coldkey's returns from GET /portfolio-pnl-apy/: APY over 7 days, 30 days and all time, realized and unrealized profit and loss in rao and USD under two cost-basis methods, and the unrealized move of the last 24 hours. include_subnets adds the same per subnet, with fewer fields where the coldkey held many: `fields` names those to keep.",
      input: z.strictObject({
        coldkey,
        include_subnets: z.boolean().optional().describe("Add the per-subnet breakdown."),
        fields: listFields("subnets", PNL_SPARE.subnets),
      }),
      call: (a) => ({
        path: "/portfolio-pnl-apy/",
        query: { account: a.coldkey, include_subnets: a.include_subnets },
        shape: listOf("subnets", a.fields, PNL_SPARE),
      }),
    }),
    define({
      name: "get_account_ledger",
      title: "Coldkey ledger",
      operation: "/v1/account-ledger/",
      description:
        "Every TAO and alpha movement of one coldkey, newest first, from GET /v1/account-ledger/: buys, sells, swaps, moves, transfers and burns, TAO paid for gamma or for shares of a validator's basket and paid back for them, with `kind`, netuid, tao_rao (rao), alpha_rao (alpha rao), unit_price_rao (rao per alpha) and the TAO/USD price at the block. Paged with page and page_size; auto-staked rewards only with include_rewards.",
      input: z.strictObject({
        coldkey,
        page: page("Page, from 1."),
        page_size: pageSize(100, "Rows per page, 25 by default, 100 at most."),
        kinds: z.string().optional().describe("Comma-separated kinds, such as alpha_buy,alpha_sell,tao_transfer_out."),
        netuid: netuid.optional(),
        include_rewards: z
          .boolean()
          .optional()
          .describe("Add alpha_reward rows, to the kinds named if any: they outnumber every other kind."),
        success: z.boolean().optional().describe("true drops movements the chain rejected."),
        min_value_rao: z.number().int().min(0).optional().describe("Keep movements whose TAO leg is at least this many rao."),
      }),
      call: (a) => ({
        path: "/v1/account-ledger/",
        query: {
          account: a.coldkey,
          page: a.page,
          page_size: a.page_size,
          // The API reads include_rewards only where no kind is named.
          kinds: a.kinds && a.include_rewards && !/\balpha_reward\b/.test(a.kinds) ? `${a.kinds},alpha_reward` : a.kinds,
          netuid: a.netuid,
          include_rewards: a.include_rewards,
          success: a.success,
          min_value_rao: a.min_value_rao,
        },
      }),
    }),
    define({
      name: "get_account_transactions",
      title: "Coldkey transfers",
      operation: "/account-transactions/",
      description:
        "One coldkey's stake operations and TAO transfers, newest first, from GET /account-transactions/, amounts in rao. Two lists paged together with limit and offset (offset 10,000 at most), with no totals: a list shorter than limit is the last page.",
      input: z.strictObject({
        coldkey,
        limit: z.number().int().min(0).max(500).optional().describe("Rows per list, 25 here by default."),
        offset: z.number().int().min(0).max(10000).optional().describe("Rows to skip in each list."),
      }),
      call: (a) => ({ path: "/account-transactions/", query: { account: a.coldkey, limit: a.limit ?? 25, offset: a.offset } }),
    }),
    define({
      name: "list_trades",
      title: "List trades",
      operation: "/trades/",
      description:
        "Buys and sells of alpha against the subnet pools, newest first, one row per leg, from GET /trades/: side, operation, netuid, coldkey, hotkey, tao_rao (rao, fee included), alpha (alpha rao) and unit_price_rao (rao per alpha). Filter by subnet, account, validator or date. For deeper pages pass `before` set to the previous answer's pagination.next_before.",
      input: z.strictObject({
        netuid: netuid.optional(),
        coldkey: address("Only this coldkey's legs.").optional(),
        hotkey: address("Only legs on this hotkey.").optional(),
        validator: address("Only this validator's legs.").optional(),
        side: choices(operations, "/trades/", "side")
          .optional()
          .describe("buy or sell; move, which needs hotkey or validator, keeps the moves of stake within one subnet."),
        operation: choices(operations, "/trades/", "operation")
          .optional()
          .describe("wrapped keeps swap, move and transfer legs; plain keeps the others."),
        success: z.boolean().optional().describe("Only legs whose extrinsic succeeded (true) or failed (false)."),
        date_from: date("Inclusive start"),
        date_to: date("EXCLUSIVE end, at 00:00 UTC that day"),
        min_value_rao: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Smallest leg, in rao. Without netuid, coldkey, hotkey or validator, it needs a date_from within the last 90 days."),
        max_value_rao: z.number().int().min(0).optional().describe("Largest leg, in rao."),
        page: page("Page, from 1; a page may start at most 10,000 rows deep, and before reads on past it."),
        page_size: pageSize(200, "Rows per page, 25 here by default, 200 at most."),
        before: z.string().optional().describe("Cursor {block}-{id} from pagination.next_before, for the next page; it overrides page."),
      }),
      call: (a) => ({
        path: "/trades/",
        query: {
          netuid: a.netuid,
          coldkey: a.coldkey,
          hotkey: a.hotkey,
          validator: a.validator,
          side: a.side,
          operation: a.operation,
          success: a.success === undefined ? undefined : String(a.success),
          date_from: a.date_from,
          date_to: a.date_to,
          min_value_rao: a.min_value_rao,
          max_value_rao: a.max_value_rao,
          page: a.page,
          page_size: a.page_size ?? 25,
          before: a.before,
        },
      }),
    }),
    define({
      name: "get_network_stats",
      title: "Network stats",
      operation: "/network-stats/",
      description:
        "How the network's TAO splits on one day, from GET /network-stats/: stake on root, TAO in subnet pools, free TAO and the TAO burned since 2026-12-16 (in rao and in TAO), the sum of alpha prices, the subnets' market cap in TAO, the subnet registration cost and account counts. The latest day unless `date` is given.",
      input: z.strictObject({ date: z.string().optional().describe("YYYY-MM-DD: the snapshot on or before that day.") }),
      call: (a) => ({ path: "/network-stats/", query: { date: a.date } }),
    }),
  ];
}
