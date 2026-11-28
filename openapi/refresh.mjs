#!/usr/bin/env node
// One request per run, never in a loop: the API blocks an address that keeps exceeding its per-IP limits.
import { writeFile } from "node:fs/promises";

const SOURCE = "https://api.taoswap.org/schema/?format=json";
const TARGET = new URL("./taoswap-api.json", import.meta.url);
const USER_AGENT = "taoswap-schema-refresh (+https://github.com/kusanagi-ventures/taoswap-sdk)";

const response = await fetch(SOURCE, {
  headers: { Accept: "application/json", "User-Agent": USER_AGENT },
  signal: AbortSignal.timeout(60_000),
});
if (!response.ok) {
  console.error(`GET ${SOURCE} answered ${response.status} ${response.statusText}`);
  process.exit(1);
}
const schema = await response.json();
if (typeof schema.openapi !== "string" || typeof schema.paths !== "object") {
  console.error(`GET ${SOURCE} did not answer an OpenAPI document`);
  process.exit(1);
}
await writeFile(TARGET, `${JSON.stringify(schema, null, 2)}\n`);
console.log(`Saved OpenAPI ${schema.openapi}, API ${schema.info?.version}, ${Object.keys(schema.paths).length} paths`);
