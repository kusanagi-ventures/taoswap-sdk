// Prints, as Markdown, what a schema refresh changes: node openapi/diff-operations.mjs <old.json> <new.json>
// Operations compare with every $ref inlined, so a change in a shared component shows on each operation that uses it.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** JSON with sorted keys, so a refresh that only reorders keys changes nothing. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? "null";
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(",")}}`;
}

function target(schema, ref) {
  return ref
    .replace(/^#\//, "")
    .split("/")
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce((parent, key) => (isObject(parent) ? parent[key] : undefined), schema);
}

/** `node` with its $refs replaced by their targets; `examples` splits off the example values, compared on their own. */
function inline(schema, node, examples, seen = new Set()) {
  if (Array.isArray(node)) return node.map((item) => inline(schema, item, examples, seen));
  if (!isObject(node)) return node;
  if (typeof node.$ref === "string") {
    if (seen.has(node.$ref)) return { $ref: node.$ref };
    return inline(schema, target(schema, node.$ref), examples, new Set([...seen, node.$ref]));
  }
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "example" || key === "examples") examples.push(canonical(value));
    else out[key] = inline(schema, value, examples, seen);
  }
  return out;
}

function operations(schema) {
  const found = new Map();
  for (const [path, item] of Object.entries(schema.paths ?? {})) {
    for (const method of METHODS) {
      if (!isObject(item?.[method])) continue;
      const examples = [];
      const shape = inline(schema, { ...item[method], pathParameters: item.parameters ?? [] }, examples);
      found.set(`${method.toUpperCase()} ${path}`, { shape: canonical(shape), examples: examples.join("\n") });
    }
  }
  return found;
}

function compare(before, after, same) {
  const added = [...after.keys()].filter((key) => !before.has(key));
  const removed = [...before.keys()].filter((key) => !after.has(key));
  const changed = [...after.keys()].filter((key) => before.has(key) && !same(before.get(key), after.get(key)));
  return { added, removed, changed };
}

/** What changes from `before` to `after`: operations, component schemas, and the guide in `info.description`. */
export function diffSchemas(before, after) {
  const [old, next] = [operations(before), operations(after)];
  const ops = compare(old, next, (a, b) => a.shape === b.shape);
  const examples = [...next.keys()].filter(
    (key) => old.has(key) && old.get(key).shape === next.get(key).shape && old.get(key).examples !== next.get(key).examples,
  );
  const components = (schema) => new Map(Object.entries(schema.components?.schemas ?? {}).map(([name, value]) => [name, canonical(value)]));
  const schemas = compare(components(before), components(after), (a, b) => a === b);
  const lines = (text) => String(text ?? "").split("\n");
  const [oldGuide, newGuide] = [lines(before.info?.description), lines(after.info?.description)];
  const guide = [
    ...oldGuide.filter((line) => !newGuide.includes(line)).map((line) => `- ${line}`),
    ...newGuide.filter((line) => !oldGuide.includes(line)).map((line) => `+ ${line}`),
  ];
  return { versions: [before.info?.version ?? "unknown", after.info?.version ?? "unknown"], operations: ops, examples, schemas, guide };
}

export function markdown(diff) {
  const list = (title, keys) => [
    `### ${title} (${keys.length})`,
    "",
    ...(keys.length ? keys.map((key) => `- \`${key}\``) : ["- none"]),
    "",
  ];
  const { added, removed, changed } = diff.operations;
  return [
    `API ${diff.versions[0]} to ${diff.versions[1]}: ${added.length} operations added, ${removed.length} removed, ${changed.length} changed; ${diff.schemas.changed.length + diff.schemas.added.length + diff.schemas.removed.length} component schemas touched; the guide ${diff.guide.length ? "changed" : "unchanged"}.`,
    "",
    ...list("Operations added", added),
    ...list("Operations removed", removed),
    ...list("Operations changed, references inlined", changed),
    ...list("Operations whose examples alone changed", diff.examples),
    ...list("Component schemas added", diff.schemas.added),
    ...list("Component schemas removed", diff.schemas.removed),
    ...list("Component schemas changed", diff.schemas.changed),
    "### The guide in info.description",
    "",
    ...(diff.guide.length ? ["```diff", ...diff.guide, "```"] : ["- unchanged"]),
    "",
  ].join("\n");
}

if (existsSync(process.argv[1] ?? "") && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  console.log(markdown(diffSchemas(read(process.argv[2]), read(process.argv[3]))));
}
