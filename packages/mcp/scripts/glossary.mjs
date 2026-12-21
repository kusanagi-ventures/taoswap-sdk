// Writes data/glossary.json, the server's copy of the glossary docs.taoswap.org publishes: what each figure means, its formula, and the
// API request and fields behind it. Usage: node packages/mcp/scripts/glossary.mjs, after the docs change.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DOCS = "https://docs.taoswap.org";

/** `results[].a.b_{x,y}, .c (note) / d` as the paths it stands for on a row: a part that opens with a dot keeps the parent of the last. */
export function fieldPaths(text) {
  const expand = (part) => {
    const group = part.match(/\{([^{}]*)\}/);
    return group ? group[1].split(",").flatMap((choice) => expand(part.replace(group[0], choice.trim()))) : [part];
  };
  const paths = [];
  let parent = "";
  let depth = 0;
  let part = "";
  const parts = [];
  for (const letter of text.replace(/\([^()]*\)/g, " ")) {
    if (letter === "{") depth++;
    if (letter === "}") depth--;
    if (depth === 0 && /[,/+;\s]/.test(letter)) {
      parts.push(part);
      part = "";
    } else part += letter;
  }
  for (const raw of [...parts, part]) {
    const name = raw.replace(/\[\d*\]|\s/g, "");
    if (!/^\.?[a-z][\w.{},]*$/i.test(name) || /^(?:and|or|each|envelope)$/.test(name)) continue;
    const whole = name.startsWith(".") ? `${parent}${name}` : name;
    parent = whole.includes(".") ? whole.slice(0, whole.lastIndexOf(".")) : "";
    paths.push(...expand(whole));
  }
  return [...new Set(paths.map((path) => path.replace(/^results\./, "")))];
}

/** The entries of the glossary pages, from the docs' index and their full text. */
export function glossary(index, curly) {
  // The docs link their own pages by path, which leads nowhere outside them.
  const full = curly
    .replace(/\[([^\]]+)\]\(\/[^)]*\)/g, "$1")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"');
  const pages = new Map(
    [...index.matchAll(/^- \[([^\]]+)\]\((https:\/\/[^)]+\/glossary\/[a-z-]+\/)\)/gm)].map(([, title, url]) => [title, url]),
  );
  const entries = [];
  for (const [title, url] of pages) {
    const start = full.indexOf(`\n# ${title}\n`);
    if (start < 0) throw new Error(`the docs' full text has no page titled ${title}`);
    const end = full.slice(start + 3).search(/^# (?!#)/m);
    const page = full.slice(start, end < 0 ? undefined : start + 3 + end);
    for (const [, name, anchor, body] of page.matchAll(
      /^## (.+)\n+\[Section titled [^\n]*\]\((#[\w-]+)\)\n([\s\S]*?)(?=^## |(?![\s\S]))/gm,
    )) {
      const paragraphs = body.trim().split(/\n{2,}/);
      const formula = paragraphs.find((text) => text.startsWith("**Formula:**"));
      const source = paragraphs.find((text) => /^\*\*(API request|Data source|Source)/.test(text));
      const request = source?.match(/`GET ([^`]+)`(?:, response field `([^`]+)`)?/);
      const prose = paragraphs.filter((text) => text !== formula && text !== source).map((text) => text.replace(/\s+/g, " "));
      if (!formula || prose.length === 0) throw new Error(`${name} has no definition or no formula`);
      entries.push({
        name,
        page: `${url}${anchor}`,
        definition: prose[0],
        formula: formula.replace("**Formula:**", "").trim().replace(/^`|`$/g, ""),
        ...(prose.length > 1 ? { notes: prose.slice(1).join(" ") } : {}),
        ...(source ? { source: source.replace(/^\*\*[^*]+\*\*\s*/, "").replace(/\s+/g, " ") } : {}),
        ...(request ? { request: request[1], fields: fieldPaths(request[2] ?? "") } : {}),
      });
    }
  }
  return entries;
}

if (existsSync(process.argv[1] ?? "") && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const read = async (name) => {
    const answer = await fetch(`${DOCS}/${name}`, { headers: { "User-Agent": "taoswap-sdk glossary" } });
    if (!answer.ok) throw new Error(`GET ${answer.url} answered ${answer.status}`);
    return answer.text();
  };
  const entries = glossary(await read("llms.txt"), await read("llms-full.txt"));
  const target = new URL("../data/glossary.json", import.meta.url);
  const before = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")).length : 0;
  writeFileSync(target, `[\n${entries.map((entry) => `  ${JSON.stringify(entry)}`).join(",\n")}\n]\n`);
  console.log(`${entries.length} entries, ${before} before.`);
}
