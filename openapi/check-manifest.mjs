#!/usr/bin/env node
// Fails when an operation of manifest.json is missing from the schema copy, deprecated, or not marked stable while the schema marks stability.
// Usage: node openapi/check-manifest.mjs [path/to/schema.json]
import { readFileSync } from "node:fs";

const schemaFile = process.argv[2] ?? new URL("./taoswap-api.json", import.meta.url);
const schema = JSON.parse(readFileSync(schemaFile, "utf8"));
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));

const methods = ["get", "put", "post", "delete", "patch", "options", "head", "trace"];
const operations = Object.values(schema.paths ?? {}).flatMap((item) => methods.map((method) => item[method]).filter(Boolean));
const stabilityPublished = operations.some((operation) => "x-stability" in operation);

const problems = [];
for (const [path, users] of Object.entries(manifest.operations)) {
  const callers = [...users.mcp.map((tool) => `MCP ${tool}`), ...users.python.map((name) => `Python ${name}`)].join(", ") || "no caller";
  const operation = schema.paths?.[path]?.get;
  if (!operation) {
    problems.push(`GET ${path} is missing from the schema (${callers})`);
    continue;
  }
  if (operation.deprecated || operation["x-sunset"]) {
    problems.push(`GET ${path} is deprecated, sunset ${operation["x-sunset"] ?? "unknown"} (${callers})`);
  }
  if (stabilityPublished && operation["x-stability"] !== "stable") {
    problems.push(`GET ${path} has x-stability ${JSON.stringify(operation["x-stability"] ?? null)}, not "stable" (${callers})`);
  }
}

const count = Object.keys(manifest.operations).length;
if (!stabilityPublished)
  console.log("Note: the schema marks no operation with x-stability yet; only presence and deprecation are checked.");
if (problems.length > 0) {
  console.error(
    `The manifest's ${count} operations have ${problems.length} problem(s):\n${problems.map((line) => `- ${line}`).join("\n")}`,
  );
  process.exit(1);
}
console.log(`All ${count} manifest operations are in the schema (API ${schema.info?.version}) and none is deprecated.`);
