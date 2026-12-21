// Bundles the schema copy, without its response examples, the manifest and the glossary next to the built server, which reads them at start.
import { readFileSync, writeFileSync } from "node:fs";

const read = (name) => JSON.parse(readFileSync(new URL(`../../../openapi/${name}`, import.meta.url), "utf8"));
const write = (name, data) => writeFileSync(new URL(`../dist/${name}`, import.meta.url), JSON.stringify(data));

// A key named example or examples inside `properties` is a field of the API, not an example: it stays.
function stripExamples(node, inProperties = false) {
  if (Array.isArray(node)) return node.map((item) => stripExamples(item));
  if (node === null || typeof node !== "object") return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (!inProperties && (key === "example" || key === "examples")) continue;
    out[key] = stripExamples(value, key === "properties");
  }
  return out;
}

write("taoswap-api.json", stripExamples(read("taoswap-api.json")));
write("manifest.json", read("manifest.json"));
write("glossary.json", JSON.parse(readFileSync(new URL("../data/glossary.json", import.meta.url), "utf8")));
