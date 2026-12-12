import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { manifestProblems } from "./check-manifest.mjs";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const schema = JSON.parse(read("./taoswap-api.json"));
const manifest = JSON.parse(read("./manifest.json"));

const stable = { get: { "x-stability": "stable" } };
const users = { mcp: ["get_thing"], python: ["thing"] };

describe("check-manifest", () => {
  it("accepts the committed manifest against the committed schema copy", () => {
    assert.deepEqual(manifestProblems(schema, manifest), []);
  });

  it("reports an operation of the manifest that left, is leaving or is not stable, with who calls it", () => {
    const paths = {
      "/leaving/": { get: { "x-stability": "stable", deprecated: true, "x-sunset": "2027-06-30" } },
      "/loose/": { get: {} },
    };
    assert.deepEqual(manifestProblems({ paths }, { operations: { "/gone/": users, "/leaving/": users, "/loose/": users } }), [
      "GET /gone/ is missing from the schema (MCP get_thing, Python thing)",
      "GET /leaving/ is deprecated, sunset 2027-06-30 (MCP get_thing, Python thing)",
      'GET /loose/ has x-stability null, not "stable" (MCP get_thing, Python thing)',
    ]);
  });

  it("reports a stable operation that the manifest neither names nor leaves out", () => {
    const paths = { "/things/": stable, "/new/": stable, "/large/": stable, "/loose/": { get: {} } };
    const operations = { "/things/": users };
    assert.deepEqual(manifestProblems({ paths }, { operations, left_out: { "/large/": "Too large for a tool." } }), [
      "GET /new/ is stable and in neither operations nor left_out: name a tool or a method that calls it, or why none does",
    ]);
    assert.equal(manifestProblems({ paths }, { operations }).length, 2, "nothing is left out without the list");
  });

  it("reports an operation left out that a tool calls, that is not stable, or that has no reason", () => {
    const paths = { "/things/": stable, "/loose/": { get: {} }, "/silent/": stable };
    const left_out = { "/things/": "No one asked.", "/loose/": "Not stable.", "/gone/": "Not there.", "/silent/": "" };
    assert.deepEqual(manifestProblems({ paths }, { operations: { "/things/": users }, left_out }), [
      "GET /things/ is in both operations and left_out",
      "GET /loose/ is in left_out and is not a stable operation of the schema",
      "GET /gone/ is in left_out and is not a stable operation of the schema",
      "GET /silent/ is in left_out without a reason",
    ]);
  });

  it("finds in the README's Stability section the schema's stable operations, all of them and no other", () => {
    const section = /^## Stability\n([\s\S]*?)^## /m.exec(read("../README.md"))?.[1] ?? "";
    const listed = [...section.matchAll(/`(\/[^`]*\/)`/g)].map(([, path]) => path);
    const marked = Object.keys(schema.paths).filter((path) => schema.paths[path].get?.["x-stability"] === "stable");
    assert.deepEqual(listed.sort(), marked.sort());
  });
});
