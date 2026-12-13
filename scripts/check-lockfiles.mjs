// Fails when a lockfile would install anything but the reviewed packages from the public registries.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The workspace links an npm lockfile of this repository may hold, by install path. */
export const WORKSPACES = {
  "node_modules/taoswap": "packages/client",
  "node_modules/taoswap-mcp": "packages/mcp",
  "node_modules/taoswap-signer": "packages/signer",
};

/** The one entry that may wait for its tarball: the MCP server's own client, pinned once its release is on npm. */
const UNPINNED = { file: "packages/mcp/npm-shrinkwrap.json", key: "node_modules/taoswap" };

/**
 * Problems of an npm lockfile (v3): every package from registry.npmjs.org at its own name and version, with sha512, without an
 * install script, and no other link.
 */
export function npmLockProblems(file, lock, workspaces = WORKSPACES) {
  const problems = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === "") continue;
    if (!key.startsWith("node_modules/") && !key.includes("/node_modules/")) {
      if (!Object.values(workspaces).includes(key)) problems.push(`${file}: ${key} is a folder outside the workspaces`);
      continue;
    }
    if (entry.link) {
      if (workspaces[key] !== entry.resolved) problems.push(`${file}: ${key} links to ${entry.resolved}, not to its workspace`);
      continue;
    }
    if (entry.hasInstallScript) problems.push(`${file}: ${key} runs an install script`);
    // The folder is the name the code imports: an alias, which npm records in `name`, would put another package behind it.
    const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    const expected = `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${entry.version}.tgz`;
    if (entry.resolved === undefined) {
      if (!(file === UNPINNED.file && key === UNPINNED.key)) problems.push(`${file}: ${key} has no resolved URL`);
      continue;
    }
    if (entry.resolved !== expected) problems.push(`${file}: ${key} resolves to ${entry.resolved}, not ${expected}`);
    if (!String(entry.integrity ?? "").startsWith("sha512-")) problems.push(`${file}: ${key} has no sha512 integrity`);
  }
  return problems;
}

/** Problems of a uv.lock: every package from PyPI, its files on files.pythonhosted.org, and the project itself as `editable = "."`. */
export function uvLockProblems(file, text) {
  const problems = [];
  for (const [, source] of text.matchAll(/^source = (\{.*\})$/gm)) {
    if (source !== '{ registry = "https://pypi.org/simple" }' && source !== '{ editable = "." }')
      problems.push(`${file}: source ${source}`);
  }
  for (const [, url] of text.matchAll(/\burl = "([^"]+)"/g)) {
    if (!url.startsWith("https://files.pythonhosted.org/packages/")) problems.push(`${file}: ${url}`);
  }
  for (const [spec] of text.matchAll(/\b(?:git|path|directory|editable|virtual) = "[^"]*"/g)) {
    if (spec !== 'editable = "."') problems.push(`${file}: ${spec}`);
  }
  return problems;
}

if (existsSync(process.argv[1] ?? "") && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const root = new URL("../", import.meta.url);
  const read = (file) => readFileSync(new URL(file, root), "utf8");
  const problems = [
    ...["package-lock.json", "packages/mcp/npm-shrinkwrap.json", "packages/signer/npm-shrinkwrap.json"].flatMap((file) =>
      npmLockProblems(file, JSON.parse(read(file))),
    ),
    ...uvLockProblems("python/uv.lock", read("python/uv.lock")),
  ];
  if (problems.length > 0) {
    console.error(`Lockfile entries outside the reviewed registries:\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log("Every lockfile entry resolves to its own name and version on registry.npmjs.org or PyPI.");
}
