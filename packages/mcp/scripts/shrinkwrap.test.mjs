import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build, pinClient, sameTarballFiles } from "./shrinkwrap.mjs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const lock = readJson("../../../package-lock.json");
const pkg = readJson("../package.json");
const client = readJson("../../client/package.json");

describe("shrinkwrap", () => {
  it("matches the committed file", () => {
    const committed = readJson("../npm-shrinkwrap.json");
    assert.deepEqual(build(lock, pkg, client), committed);
  });

  it("matches the signer's committed file, which holds no package of this repository and nothing the signer does not import", () => {
    const signer = readJson("../../signer/package.json");
    const tree = build(lock, signer, client);
    assert.deepEqual(tree, readJson("../../signer/npm-shrinkwrap.json"));
    assert.equal(tree.packages["node_modules/taoswap"], undefined);
    const names = Object.keys(tree.packages).filter((key) => key !== "");
    for (const name of ["@noble/hashes", "@noble/curves", "@scure/sr25519", "@scure/bip39"])
      assert.ok(names.includes(`node_modules/${name}`), name);
    for (const key of names) assert.match(tree.packages[key].resolved, /^https:\/\/registry\.npmjs\.org\//, key);
    const scripted = structuredClone(lock);
    scripted.packages["node_modules/@scure/bip39"].hasInstallScript = true;
    assert.throws(() => build(scripted, signer, client), /@scure\/bip39 runs an install script/);
  });

  it("carries a dependency the client gains", () => {
    const withTiny = structuredClone(lock);
    withTiny.packages["node_modules/tiny"] = {
      version: "1.0.0",
      resolved: "https://registry.npmjs.org/tiny/-/tiny-1.0.0.tgz",
      integrity: "sha512-x",
      license: "MIT",
    };
    const tree = build(withTiny, pkg, { ...client, dependencies: { tiny: "1.0.0" } });
    assert.deepEqual(tree.packages["node_modules/taoswap"].dependencies, { tiny: "1.0.0" });
    assert.equal(tree.packages["node_modules/tiny"].version, "1.0.0");
  });

  it("pins the client only when npm serves the files the tests ran on", () => {
    const entry = { version: "0.1.0", license: "MIT" };
    const base = { spec: "taoswap@0.1.0", tarball: "https://registry.npmjs.org/taoswap/-/taoswap-0.1.0.tgz", integrity: "sha512-a" };
    const fail = () => assert.fail("the archive is downloaded only when the integrities differ");
    const serves = (integrity, sameFiles) => () => ({ integrity, sameFiles });
    assert.equal(pinClient(entry, { ...base, localIntegrity: "sha512-a", published: fail }).integrity, "sha512-a");
    const other = { ...base, localIntegrity: "sha512-b" };
    assert.equal(pinClient(entry, { ...other, published: serves("sha512-a", true) }).resolved, base.tarball);
    assert.throws(() => pinClient(entry, { ...other, published: serves("sha512-a", false) }), /differs from packages\/client/);
    assert.throws(() => pinClient(entry, { ...base, tarball: undefined, localIntegrity: "sha512-a", published: fail }), /not on npm yet/);
  });

  it("pins only the archive it compared, from the registry's own address and by its sha512", () => {
    const entry = { version: "0.1.0", license: "MIT" };
    const tarball = "https://registry.npmjs.org/taoswap/-/taoswap-0.1.0.tgz";
    const base = { spec: "taoswap@0.1.0", tarball, integrity: "sha512-a", localIntegrity: "sha512-b" };
    const published = () => ({ integrity: "sha512-c", sameFiles: true });
    assert.throws(() => pinClient(entry, { ...base, published }), /npm announces sha512-a and serves sha512-c/);
    const same = { ...base, localIntegrity: "sha512-a", published };
    assert.throws(
      () => pinClient(entry, { ...same, tarball: "https://example.com/taoswap-0.1.0.tgz" }),
      /resolves to https:\/\/example\.com/,
    );
    assert.throws(() => pinClient(entry, { ...same, integrity: "sha1-a", localIntegrity: "sha1-a" }), /no sha512 integrity/);
  });

  it("compares two client tarballs by their files, not their bytes", () => {
    const work = mkdtempSync(join(tmpdir(), "taoswap-pin-test-"));
    try {
      const root = fileURLToPath(new URL("../../../", import.meta.url));
      const [packed] = JSON.parse(
        execFileSync("npm", ["pack", "--workspace", "packages/client", "--pack-destination", work, "--json"], {
          cwd: root,
          encoding: "utf8",
        }),
      );
      const tar = (...args) => execFileSync("tar", args, { cwd: work });
      tar("-xzf", packed.filename);
      tar("-cf", "same.tar", "package");
      execFileSync("gzip", ["-9", "same.tar"], { cwd: work });
      writeFileSync(join(work, "package", "README.md"), "tampered\n");
      tar("-czf", "tampered.tgz", "package");
      assert.equal(sameTarballFiles(work, packed.filename, "same.tar.gz"), true, "another compression, the same files");
      assert.equal(sameTarballFiles(work, packed.filename, "tampered.tgz"), false);
      assert.throws(() => sameTarballFiles(work, packed.filename, `./${packed.filename}`), /compared with itself/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
