/** The API's GET operations, read from the bundled OpenAPI copy: what `list_api_operations` lists and `call_api` accepts. */

import { ellipsis, isObject, type JsonObject } from "./json.ts";

type Node = JsonObject;

export interface OpenApiDocument {
  info?: { version?: string };
  paths: Record<string, Record<string, unknown>>;
  components?: Node;
}

export interface Manifest {
  operations: Record<string, { mcp: string[]; python: string[] }>;
}

export interface ApiParameter {
  name: string;
  in: string;
  required: boolean;
  type: string;
  enum: string[] | undefined;
  description: string;
}

export interface ApiOperation {
  path: string;
  operationId: string;
  summary: string;
  description: string;
  tag: string;
  deprecated: boolean;
  sunset: string | null;
  rate: string | null;
  stable: boolean;
  parameters: ApiParameter[];
  response: unknown;
  /** Literal segments first, so `/v2/subnets/network-reg-cost/` wins over `/v2/subnets/{netuid}/`. */
  specificity: number;
  pattern: RegExp;
}

const oneLine = (text: unknown, max: number): string => {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return ellipsis(flat, max);
};

export function resolve(schema: OpenApiDocument, node: unknown): Node {
  let current = node;
  for (let depth = 0; depth < 32; depth++) {
    if (isObject(current) && typeof current.$ref === "string") {
      current = current.$ref
        .replace(/^#\//, "")
        .split("/")
        .reduce<unknown>((parent, key) => (isObject(parent) ? parent[key] : undefined), schema);
    } else if (isObject(current) && Array.isArray(current.allOf) && current.allOf.length === 1 && !("properties" in current)) {
      const { allOf, ...outer } = current;
      current = { ...resolve(schema, allOf[0]), ...outer };
    } else break;
  }
  return isObject(current) ? current : {};
}

const rawMembers = (node: Node): unknown[] | undefined =>
  Array.isArray(node.oneOf) ? node.oneOf : Array.isArray(node.anyOf) ? node.anyOf : undefined;
/** A `$ref`'s schema name, such as SearchSubnetHit: how a union member reads in a field list. */
const refName = (node: unknown): string | undefined =>
  isObject(node) && typeof node.$ref === "string" ? node.$ref.split("/").pop() : undefined;

function typeName(schema: OpenApiDocument, node: unknown, depth = 0): string {
  const resolved = resolve(schema, node);
  const members = rawMembers(resolved);
  let type =
    typeof resolved.type === "string"
      ? resolved.type
      : members && depth < 2
        ? members.map((member) => refName(member) ?? typeName(schema, member, depth + 1)).join(" or ")
        : members
          ? "union"
          : "object";
  if (type === "array") {
    const items = typeName(schema, resolved.items, depth + 1);
    type = `${items.includes(" or ") ? `(${items})` : items}[]`;
  }
  if (Array.isArray(resolved.enum)) type = `${type} (${resolved.enum.join(" | ")})`;
  return resolved.nullable ? `${type} | null` : type;
}

export function indexOperations(schema: OpenApiDocument, manifest: Manifest): ApiOperation[] {
  const operations: ApiOperation[] = [];
  for (const [path, item] of Object.entries(schema.paths)) {
    const get = item.get;
    if (!isObject(get)) continue;
    const segments = path.split("/").filter(Boolean);
    const pattern = new RegExp(
      `^/${segments.map((s) => (s.startsWith("{") ? "([^/]+)" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}/$`,
    );
    const ratelimit = isObject(get["x-ratelimit"]) ? get["x-ratelimit"] : undefined;
    const tags = Array.isArray(get.tags) ? get.tags : [];
    operations.push({
      path,
      operationId: String(get.operationId ?? ""),
      summary: oneLine(get.summary, 120),
      description: String(get.description ?? ""),
      tag: String(tags[0] ?? ""),
      deprecated: get.deprecated === true,
      sunset: typeof get["x-sunset"] === "string" ? get["x-sunset"] : null,
      rate: typeof ratelimit?.rate === "string" ? ratelimit.rate : null,
      stable: get["x-stability"] === "stable" || path in manifest.operations,
      parameters: (Array.isArray(get.parameters) ? get.parameters : []).map((raw) => {
        const parameter = resolve(schema, raw);
        const values = resolve(schema, parameter.schema).enum;
        return {
          name: String(parameter.name),
          in: String(parameter.in),
          required: parameter.required === true,
          type: typeName(schema, parameter.schema),
          enum: Array.isArray(values) ? values.map(String) : undefined,
          description: oneLine(parameter.description, 220),
        };
      }),
      response: (get.responses as Node | undefined)?.["200"],
      specificity: segments.filter((s) => !s.startsWith("{")).length,
      pattern,
    });
  }
  return operations.sort((a, b) => a.path.localeCompare(b.path));
}

const SEGMENT = /^[A-Za-z0-9_.,:-]+$/;

export function matchOperation(operations: ApiOperation[], path: string): ApiOperation | undefined {
  const segments = path.split("/").filter(Boolean);
  if (segments.some((s) => !SEGMENT.test(s) || s === "." || s === "..")) return undefined;
  return operations.filter((operation) => operation.pattern.test(path)).sort((a, b) => b.specificity - a.specificity)[0];
}

export function operationLine(operation: ApiOperation): string {
  const flags = [
    operation.stable ? "stable" : null,
    operation.deprecated ? `deprecated, sunset ${operation.sunset ?? "soon"}` : null,
    operation.rate,
  ]
    .filter(Boolean)
    .join(", ");
  return `GET ${operation.path} (${flags}): ${operation.summary}`;
}

const FIELD_DEPTH = 3;

export interface ResponseField {
  /** Its place in the answer, `[]` standing for each row of an array: `results[].market_cap`. */
  path: string;
  /** The schema of the union's member it belongs to, when members describe one field differently. */
  label: string;
  type: string;
  /** Its unit first, as the API documents it. */
  description: string;
}

/** Every response field to FIELD_DEPTH levels, through arrays and each oneOf or anyOf member. */
export function responseFields(schema: OpenApiDocument, operation: ApiOperation): ResponseField[] {
  const content = resolve(schema, operation.response).content as Node | undefined;
  const body = resolve(schema, (content?.["application/json"] as Node | undefined)?.schema);
  const fields: ResponseField[] = [];
  const seen = new Set<string>();
  // Each member of a union, with its schema name when several members describe the same field differently.
  const shapes = (node: Node): { node: Node; label: string }[] => {
    const members = rawMembers(node);
    if (!members) return [{ node, label: "" }];
    return members.flatMap((member) =>
      shapes(resolve(schema, member)).map((shape) => ({
        ...shape,
        label: shape.label || (members.length > 1 ? (refName(member) ?? "") : ""),
      })),
    );
  };
  const walk = (node: Node, prefix: string, depth: number, label: string) => {
    for (const [name, raw] of Object.entries((node.properties as Node | undefined) ?? {})) {
      const path = `${prefix}${name}`;
      const key = `${path} ${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const property = resolve(schema, raw);
      fields.push({ path, label, type: typeName(schema, raw), description: oneLine(property.description, 400) });
      if (depth >= FIELD_DEPTH) continue;
      for (const member of shapes(property)) {
        const array = member.node.type === "array";
        for (const inner of array ? shapes(resolve(schema, member.node.items)) : [member]) {
          if (isObject(inner.node.properties)) walk(inner.node, `${path}${array ? "[]" : ""}.`, depth + 1, inner.label || label);
        }
      }
    }
  };
  for (const root of body.type === "array" ? shapes(resolve(schema, body.items)) : shapes(body))
    walk(root.node, body.type === "array" ? "[]." : "", 1, root.label);
  return fields;
}

/** An operation's fields, one a line, within `budget` characters. */
function fieldLines(schema: OpenApiDocument, operation: ApiOperation, budget: number): string[] {
  const lines: string[] = [];
  let used = 0;
  let left = 0;
  for (const { path, label, type, description } of responseFields(schema, operation)) {
    const line = `- ${path}${label ? ` [${label}]` : ""} (${type}): ${ellipsis(description, 160)}`;
    if (used + line.length + 1 > budget) left++;
    else {
      lines.push(line);
      used += line.length + 1;
    }
  }
  if (left > 0) lines.push(`- and ${left} more fields, left out to stay under the answer size cap: the OpenAPI schema lists them all.`);
  return lines;
}

export function describeOperation(schema: OpenApiDocument, operation: ApiOperation, baseUrl: string, maxChars = 40_000): string {
  const parameters = operation.parameters.map((p) => `- ${p.name} (${p.in}${p.required ? ", required" : ""}, ${p.type}): ${p.description}`);
  const stability = operation.stable
    ? "Stable: removal comes with at least 180 days of notice."
    : "Not in the stable set: it can change or leave on the API's usual 7-day deprecation window.";
  const head = [
    operationLine(operation),
    stability,
    "",
    operation.description.trim(),
    "",
    "Parameters:",
    ...(parameters.length ? parameters : ["- none"]),
  ];
  const tail = `Call it in code with a plain GET on ${baseUrl}${operation.path}, filling the {braces} and adding the query.`;
  const budget = maxChars - head.join("\n").length - tail.length - 200;
  return [...head, "", "Response fields:", ...fieldLines(schema, operation, budget), "", tail].join("\n");
}
