import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHAIN_TEXT_MAX, capChainText, findList, fit, parseFields, shape } from "../src/shape.ts";

const rows = [
  { id: 1, name: "a", stake: "10.5", identity: { name: "Alpha", url: "x" } },
  { id: 2, name: "b", stake: null, identity: { name: "Beta", url: "y" } },
  { id: 3, name: "c", stake: "200", identity: { name: "Gamma", url: "z" } },
];

describe("shape", () => {
  it("finds the list: the answer, results, a named key, or the largest array of objects", () => {
    assert.equal(findList(rows)?.key, null);
    assert.equal(findList({ results: rows, other: [] })?.key, "results");
    assert.equal(findList({ count: 3, neurons: rows, tags: ["a", "b", "c", "d"] })?.key, "neurons");
    assert.equal(findList({ count: 3 }), undefined);
    assert.equal(findList({ results: rows, neurons: rows }, "neurons")?.key, "neurons");
  });

  it("projects dotted fields and keeps the envelope", () => {
    const { data, notes } = shape({ count: 3, results: rows }, { fields: "id, identity.name" });
    assert.deepEqual(data, {
      count: 3,
      results: [
        { id: 1, identity: { name: "Alpha" } },
        { id: 2, identity: { name: "Beta" } },
        { id: 3, identity: { name: "Gamma" } },
      ],
    });
    assert.deepEqual(notes, ["`results` rows keep only id, identity.name here"]);
  });

  it("reads the rows' own keys alone, so that no field reaches a prototype", () => {
    for (const name of ["__proto__.polluted", "constructor.name", "toString"])
      assert.throws(() => shape(rows, { fields: name }), { name: "ShapeError", message: new RegExp(`^No row of the list has ${name}\\.`) });
    const own = JSON.parse('[{"__proto__":{"polluted":"yes"},"id":1}]') as unknown[];
    shape(own, { fields: "__proto__.polluted,id" });
    assert.equal(({} as { polluted?: string }).polluted, undefined);
  });

  it("reads a field named twice once, and takes 200 of them at most", () => {
    assert.deepEqual(parseFields("id, id,name,id"), ["id", "name"]);
    const names = (count: number) => Array.from({ length: count }, (_, n) => `f${n}`).join(",");
    assert.equal(parseFields(names(200))?.length, 200);
    assert.throws(() => parseFields(names(201)), /^ShapeError: fields takes 200 names at most, got 201: pass "\*" to keep every field\.$/);
  });

  it("cuts and reports what third parties wrote, a game's links included", () => {
    const long = "x".repeat(300);
    const game = { entries: 3, logo_url: long, links: { site: long, x: long } };
    const { data, found } = capChainText({ results: [game] });
    const [capped] = (data as { results: (typeof game)[] }).results;
    assert.ok(found);
    for (const text of [capped?.logo_url, capped?.links.site, capped?.links.x]) assert.equal(text?.length, CHAIN_TEXT_MAX);
    assert.equal(capChainText({ results: [{ netuid: 1, status: "ok" }] }).found, false);
  });

  it("sorts decimal strings as numbers with nulls last, in both directions", () => {
    const desc = shape(rows, { sortBy: "stake" }).data as typeof rows;
    const asc = shape(rows, { sortBy: "stake", sortDir: "asc" }).data as typeof rows;
    assert.deepEqual(
      desc.map((row) => row.id),
      [3, 1, 2],
    );
    assert.deepEqual(
      asc.map((row) => row.id),
      [1, 3, 2],
    );
  });

  it("cuts from the end of a series served oldest first", () => {
    const candles = { results: [{ time: 1 }, { time: 2 }, { time: 3 }] };
    assert.deepEqual(shape(candles, { maxItems: 2, keepLast: true }).data, { results: [{ time: 2 }, { time: 3 }] });
    assert.deepEqual(shape(candles, { maxItems: 2 }).data, { results: [{ time: 1 }, { time: 2 }] });
  });

  it("treats * as every field and leaves an unshaped answer untouched", () => {
    assert.equal(parseFields("*"), undefined);
    assert.equal(parseFields(" , "), undefined);
    const answer = { results: rows };
    assert.equal(shape(answer, {}).data, answer);
  });

  it("fits a long answer by cutting rows first, then text", () => {
    const long = { results: Array.from({ length: 200 }, (_, i) => ({ i, pad: "x".repeat(40) })) };
    const { text, notes } = fit({ data: long, notes: [] }, 2000);
    assert.ok(text.length <= 2000);
    assert.ok(JSON.parse(text).results.length < 200);
    assert.match(notes[0] ?? "", /cut to its first \d+ of 200 rows/);
    const blob = fit({ data: { note: "y".repeat(5000) }, notes: [] }, 1000);
    assert.equal(blob.text.length, 1000);
    assert.match(blob.notes[0] ?? "", /incomplete/);
  });
});
