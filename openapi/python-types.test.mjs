import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { pythonTypes } from "./python-types.mjs";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const answer = (name) => ({ get: { responses: { 200: { content: { "application/json": { schema: ref(name) } } } } } });

/** The source generated when GET /things/ answers the component `Thing`, and GET /missing/ is absent from the schema. */
function generate(schemas) {
  const manifest = { operations: { "/things/": { mcp: [], python: [] }, "/missing/": { mcp: [], python: [] } } };
  return pythonTypes({ paths: { "/things/": answer("Thing") }, components: { schemas } }, manifest);
}
const definitions = (source) => source.slice(source.indexOf("]\n\n\n") + 4);

describe("python-types", () => {
  it("matches python/src/taoswap/_types.py: run npm run generate after a schema change", () => {
    const generated = pythonTypes(JSON.parse(read("./taoswap-api.json")), JSON.parse(read("./manifest.json")));
    assert.equal(generated, read("../python/src/taoswap/_types.py"));
  });

  it("puts the required keys in a total base and the others in a total=False subclass", () => {
    const thing = {
      type: "object",
      properties: { id: { type: "integer" }, name: { type: "string", nullable: true }, note: { type: "string" } },
      required: ["id", "name"],
    };
    const source = generate({ Thing: thing });
    assert.match(source, /^from typing import TypedDict\n\n__all__ = \[\n {4}"Thing",\n\]\n/m);
    assert.equal(
      definitions(source),
      [
        "class _ThingRequired(TypedDict):",
        "    id: int",
        "    name: str | None",
        "",
        "",
        "class Thing(_ThingRequired, total=False):",
        "    note: str",
        "",
      ].join("\n"),
    );
  });

  it("spells lists, free-form objects, untyped values, enums, null-only enums and unions, and leaves out what no answer reaches", () => {
    const properties = {
      tags: { type: "array", items: { type: "string" } },
      meta: { type: "object", additionalProperties: {} },
      counts: { type: "object", additionalProperties: { type: "integer" } },
      anything: {},
      side: { allOf: [ref("Side")], nullable: true },
      choice: { nullable: true, oneOf: [ref("Side"), ref("NullEnum")] },
      owner: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    };
    const source = generate({
      Thing: { type: "object", properties, required: Object.keys(properties) },
      Side: { type: "string", enum: ["buy", "sell"] },
      NullEnum: { enum: [null] },
      Unused: { type: "object", properties: { id: { type: "integer" } } },
    });
    assert.match(source, /^from typing import Any, Literal, TypeAlias, TypedDict$/m);
    assert.equal(
      definitions(source),
      [
        'Side: TypeAlias = Literal["buy", "sell"]',
        "",
        "",
        "class Thing(TypedDict):",
        "    tags: list[str]",
        "    meta: dict[str, Any]",
        "    counts: dict[str, int]",
        "    anything: Any",
        "    side: Side | None",
        "    choice: Side | None",
        "    owner: ThingOwner",
        "",
        "",
        "class ThingOwner(TypedDict):",
        "    name: str",
        "",
      ].join("\n"),
    );
  });

  it("writes keys that are no Python names, such as 24h, with the functional syntax", () => {
    const thing = {
      type: "object",
      properties: { "24h": { type: "number" }, all: { type: "integer" }, "7d": { type: "number" } },
      required: ["24h", "all"],
    };
    assert.equal(
      definitions(generate({ Thing: thing })),
      [
        "_ThingRequired = TypedDict(",
        '    "_ThingRequired",',
        "    {",
        '        "24h": float,',
        '        "all": int,',
        "    },",
        ")",
        "",
        "",
        "_ThingOptional = TypedDict(",
        '    "_ThingOptional",',
        "    {",
        '        "7d": float,',
        "    },",
        "    total=False,",
        ")",
        "",
        "",
        "class Thing(_ThingRequired, _ThingOptional):",
        "    pass",
        "",
      ].join("\n"),
    );
  });

  it("defines an alias after the types it names, and splits long lines as ruff format does", () => {
    const options = ["Valid", "Wide", "Xeric", "Young", "Zesty", "Zonal"].map((name) => `${name}OptionWithAnUnusuallyLongName`);
    const schemas = Object.fromEntries(
      options.map((name) => [name, { type: "object", properties: { kind: ref("Kind") }, required: ["kind"] }]),
    );
    const kinds = Array.from({ length: 12 }, (_, index) => `kind_number_${index + 1}`);
    const source = generate({ ...schemas, Thing: { oneOf: options.map(ref) }, Kind: { type: "string", enum: kinds } });
    const order = [...source.matchAll(/^(?:class )?(\w+)/gm)]
      .map((match) => match[1])
      .filter((name) => name.endsWith("Name") || name === "Thing");
    assert.deepEqual(order, [...options, "Thing"], "Thing sorts first, but its alias needs the six classes defined");
    assert.match(source, /^Kind: TypeAlias = Literal\[\n {4}"kind_number_1",\n(?: {4}"kind_number_\d+",\n){11}\]$/m);
    assert.match(source, /^Thing: TypeAlias = \(\n {4}ValidOptionWithAnUnusuallyLongName\n(?: {4}\| \w+\n){5}\)$/m);
    assert.ok(source.split("\n").every((line) => line.length <= 140));
  });

  it("refuses a schema name that would shadow a name of the module", () => {
    assert.throws(() => generate({ Thing: ref("Any"), Any: { type: "string" } }), /"Any" cannot name a Python type/);
  });
});
