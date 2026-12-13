#!/usr/bin/env node
// Fails when an operation of manifest.json is missing from the schema copy, deprecated, or not marked stable while the schema marks
// stability, and when a stable operation is neither in the manifest nor left out of it with a reason.
// Usage: node openapi/check-manifest.mjs [path/to/schema.json]
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const methods = ["get", "put", "post", "delete", "patch", "options", "head", "trace"];

const marksStability = (schema) =>
  Object.values(schema.paths ?? {}).some((item) => methods.some((method) => item[method] && "x-stability" in item[method]));

/** Where `manifest` and `schema` disagree: an operation called that is not there to stay, a stable one left unaccounted for. */
export function manifestProblems(schema, { operations, left_out: leftOut = {} }) {
  const stabilityPublished = marksStability(schema);
  const isStable = (path) => schema.paths?.[path]?.get?.["x-stability"] === "stable";
  const problems = [];
  for (const [path, users] of Object.entries(operations)) {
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
  for (const path of Object.keys(schema.paths ?? {})) {
    if (isStable(path) && !(path in operations) && !(path in leftOut))
      problems.push(
        `GET ${path} is stable and in neither operations nor left_out: name a tool or a method that calls it, or why none does`,
      );
  }
  for (const [path, why] of Object.entries(leftOut)) {
    if (path in operations) problems.push(`GET ${path} is in both operations and left_out`);
    else if (stabilityPublished && !isStable(path)) problems.push(`GET ${path} is in left_out and is not a stable operation of the schema`);
    else if (!why) problems.push(`GET ${path} is in left_out without a reason`);
  }
  return problems;
}

if (existsSync(process.argv[1] ?? "") && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const schema = read(process.argv[2] ?? new URL("./taoswap-api.json", import.meta.url));
  const manifest = read(new URL("./manifest.json", import.meta.url));
  const problems = manifestProblems(schema, manifest);
  if (!marksStability(schema))
    console.log("Note: the schema marks no operation with x-stability yet; only presence and deprecation are checked.");
  if (problems.length > 0) {
    console.error(`The manifest has ${problems.length} problem(s):\n${problems.map((line) => `- ${line}`).join("\n")}`);
    process.exit(1);
  }
  const [count, leftOut] = [Object.keys(manifest.operations).length, Object.keys(manifest.left_out ?? {})];
  console.log(`All ${count} manifest operations are in the schema (API ${schema.info?.version}) and none is deprecated.`);
  console.log(`Stable and left out on purpose: ${leftOut.join(", ") || "none"}.`);
}
