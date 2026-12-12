import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { npmLockProblems, uvLockProblems } from "./check-lockfiles.mjs";

const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const lock = () => JSON.parse(read("package-lock.json"));
const shrinkwrap = () => JSON.parse(read("packages/mcp/npm-shrinkwrap.json"));
const uvLock = read("python/uv.lock");
const registryEntry = (file) =>
  Object.entries(file.packages).find(([key, entry]) => key.startsWith("node_modules/") && !entry.link && entry.resolved);

describe("check-lockfiles", () => {
  it("accepts the committed lockfiles", () => {
    assert.deepEqual(npmLockProblems("package-lock.json", lock()), []);
    assert.deepEqual(npmLockProblems("packages/mcp/npm-shrinkwrap.json", shrinkwrap()), []);
    assert.deepEqual(npmLockProblems("packages/signer/npm-shrinkwrap.json", JSON.parse(read("packages/signer/npm-shrinkwrap.json"))), []);
    assert.deepEqual(uvLockProblems("python/uv.lock", uvLock), []);
  });

  it("refuses a package that runs an install script, and an entry without its tarball anywhere but the MCP server's own client", () => {
    const scripted = lock();
    const [key] = registryEntry(scripted);
    scripted.packages[key].hasInstallScript = true;
    assert.deepEqual(npmLockProblems("package-lock.json", scripted), [`package-lock.json: ${key} runs an install script`]);

    const waiting = shrinkwrap();
    delete waiting.packages["node_modules/taoswap"].resolved;
    delete waiting.packages["node_modules/taoswap"].integrity;
    assert.deepEqual(npmLockProblems("packages/mcp/npm-shrinkwrap.json", waiting), []);
    for (const file of ["packages/signer/npm-shrinkwrap.json", "package-lock.json"])
      assert.deepEqual(npmLockProblems(file, waiting), [`${file}: node_modules/taoswap has no resolved URL`]);
    const other = shrinkwrap();
    const [dependency] = registryEntry(other);
    delete other.packages[dependency].resolved;
    assert.deepEqual(npmLockProblems("packages/mcp/npm-shrinkwrap.json", other), [
      `packages/mcp/npm-shrinkwrap.json: ${dependency} has no resolved URL`,
    ]);
  });

  it("refuses a resolved URL of another package, another version or another host", () => {
    const [key, entry] = registryEntry(lock());
    for (const resolved of [
      entry.resolved.replace(/\/[^/]+$/, "/evil-1.0.0.tgz"),
      entry.resolved.replace(`-${entry.version}.tgz`, "-0.0.1.tgz"),
      entry.resolved.replace("registry.npmjs.org", "registry.example.com"),
    ]) {
      assert.notEqual(resolved, entry.resolved);
      const tampered = lock();
      tampered.packages[key].resolved = resolved;
      assert.equal(npmLockProblems("package-lock.json", tampered).length, 1, resolved);
    }
    const aliased = lock();
    Object.assign(aliased.packages[key], { name: "evil", resolved: `https://registry.npmjs.org/evil/-/evil-${entry.version}.tgz` });
    assert.equal(npmLockProblems("package-lock.json", aliased).length, 1);
    const unhashed = shrinkwrap();
    unhashed.packages[registryEntry(unhashed)[0]].integrity = "sha1-abc";
    assert.match(npmLockProblems("packages/mcp/npm-shrinkwrap.json", unhashed).join(), /no sha512 integrity/);
  });

  it("refuses a link outside the workspaces", () => {
    const moved = lock();
    moved.packages["node_modules/taoswap"].resolved = "../elsewhere";
    const extra = lock();
    extra.packages["node_modules/left-pad"] = { resolved: "vendor/left-pad", link: true };
    const folder = lock();
    folder.packages["vendor/left-pad"] = { version: "1.0.0" };
    for (const tampered of [moved, extra, folder]) assert.equal(npmLockProblems("package-lock.json", tampered).length, 1);
  });

  it("refuses a uv.lock source other than PyPI or the project itself", () => {
    const registry = 'source = { registry = "https://pypi.org/simple" }';
    for (const source of [
      'source = { git = "https://github.com/encode/httpx?rev=1#abc" }',
      'source = { path = "../httpx" }',
      'source = { editable = "../other" }',
      'source = { registry = "https://pypi.example.com/simple" }',
      'source = { url = "https://example.com/httpx-0.28.1.tar.gz" }',
    ]) {
      const tampered = uvLock.replace(registry, source);
      assert.notEqual(tampered, uvLock);
      assert.ok(uvLockProblems("python/uv.lock", tampered).length >= 1, source);
    }
  });
});
