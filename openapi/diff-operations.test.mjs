import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { diffSchemas, markdown } from "./diff-operations.mjs";

const copy = () => JSON.parse(readFileSync(new URL("./taoswap-api.json", import.meta.url), "utf8"));
const json = (schema, examples) => ({ content: { "application/json": { schema, ...(examples ? { examples } : {}) } } });
const sample = () => ({
  info: { version: "1", description: "# Guide\n\n## Units\n\nrao" },
  paths: {
    "/trades/": {
      get: { description: "Trades.", responses: { 200: json({ $ref: "#/components/schemas/Trade" }, { one: { value: { a: 1 } } }) } },
    },
    "/stats/": { get: { description: "Stats.", responses: { 200: json({ type: "object" }) } } },
  },
  components: { schemas: { Trade: { type: "object", properties: { hotkey: { type: "string" }, tao_rao: { type: "integer" } } } } },
});

describe("diff-operations", () => {
  it("finds nothing between the schema copy and itself", () => {
    const diff = diffSchemas(copy(), copy());
    assert.deepEqual(diff.operations, { added: [], removed: [], changed: [] });
    assert.deepEqual(diff.schemas, { added: [], removed: [], changed: [] });
    assert.deepEqual(diff.guide, []);
  });

  it("reports a field removed from a referenced component on the operation that uses it", () => {
    const after = sample();
    delete after.components.schemas.Trade.properties.hotkey;
    const diff = diffSchemas(sample(), after);
    assert.deepEqual(diff.operations.changed, ["GET /trades/"]);
    assert.deepEqual(diff.schemas.changed, ["Trade"]);
  });

  it("reports a changed description and a changed guide", () => {
    const after = sample();
    after.paths["/stats/"].get.description = "Stats, by hour too.";
    after.info.description = after.info.description.replace("## Units", "## Units of account");
    const diff = diffSchemas(sample(), after);
    assert.deepEqual(diff.operations.changed, ["GET /stats/"]);
    assert.deepEqual(diff.guide, ["- ## Units", "+ ## Units of account"]);
    assert.match(markdown(diff), /1 changed; 0 component schemas touched; the guide changed/);
  });

  it("lists added and removed operations, and keeps example changes apart", () => {
    const after = sample();
    delete after.paths["/stats/"];
    after.paths["/new/"] = { get: { responses: {} } };
    after.paths["/trades/"].get.responses[200].content["application/json"].examples.one.value = { a: 2 };
    const diff = diffSchemas(sample(), after);
    assert.deepEqual(diff.operations.added, ["GET /new/"]);
    assert.deepEqual(diff.operations.removed, ["GET /stats/"]);
    assert.deepEqual(diff.operations.changed, []);
    assert.deepEqual(diff.examples, ["GET /trades/"]);
  });

  it("ignores keys that only move", () => {
    const after = sample();
    const { hotkey, tao_rao } = after.components.schemas.Trade.properties;
    after.components.schemas.Trade.properties = { tao_rao, hotkey };
    assert.deepEqual(diffSchemas(sample(), after).operations.changed, []);
  });
});
