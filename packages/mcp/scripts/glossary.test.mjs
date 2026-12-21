import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fieldPaths, glossary } from "./glossary.mjs";

const INDEX = `# Docs
- [Price](https://docs.example.org/glossary/price/): what a price is
- [Swap](https://docs.example.org/guides/swap/): not a glossary page
`;

const page = (...entries) => `
# Price

What this page holds.

${entries.join("\n\n")}

# Next page

## Not an entry
`;

const FDV = `## FDV

[Section titled “FDV”](#fdv)

What the subnet’s alpha is worth
once all of it exists.

**Formula:** \`21,000,000 α × price\`

Compare it with [Market Cap](/glossary/price/#market-cap).

**API request:** \`GET https://api.example.org/v2/subnets/\`, response field \`results[].fdv (fdv_usd for the USD value)\`.`;

describe("the glossary's copy", () => {
  it("takes each entry's definition, formula, note and API fields, with the page to cite", () => {
    assert.deepEqual(glossary(INDEX, page(FDV)), [
      {
        name: "FDV",
        page: "https://docs.example.org/glossary/price/#fdv",
        definition: "What the subnet's alpha is worth once all of it exists.",
        formula: "21,000,000 α × price",
        notes: "Compare it with Market Cap.",
        source: "`GET https://api.example.org/v2/subnets/`, response field `results[].fdv (fdv_usd for the USD value)`.",
        request: "https://api.example.org/v2/subnets/",
        fields: ["fdv"],
      },
    ]);
  });

  it("stops at an entry the docs no longer write the same way, rather than drop its formula", () => {
    assert.throws(() => glossary(INDEX, page(FDV.replace("**Formula:**", "Formula:"))), /FDV has no definition or no formula/);
    assert.throws(() => glossary(INDEX, "\n# Another page\n"), /no page titled Price/);
  });
});

describe("fieldPaths", () => {
  it("writes out the short forms the docs use for several fields", () => {
    for (const [text, paths] of [
      ["results[].depth.{up_2pct, up_5pct}", ["depth.up_2pct", "depth.up_5pct"]],
      ["results[].dereg.risk_level, .prune_rank", ["dereg.risk_level", "dereg.prune_rank"]],
      ["price_evolution_h_1 / price_evolution_h_24 (in percent)", ["price_evolution_h_1", "price_evolution_h_24"]],
      ["root_in_pool and alpha_in_pool", ["root_in_pool", "alpha_in_pool"]],
      ["", []],
    ])
      assert.deepEqual(fieldPaths(text), paths, text);
  });
});
