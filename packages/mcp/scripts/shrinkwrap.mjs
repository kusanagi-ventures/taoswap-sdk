// Writes each server's npm-shrinkwrap.json, the exact tree `npx taoswap-mcp` or `npx taoswap-signer` installs, from the reviewed
// root package-lock.json. --check fails when a committed file is out of step with the lockfile.
// --pin-client records the published client's tarball and integrity once the client on npm proves to be the one the MCP tests ran on.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { npmLockProblems } from "../../../scripts/check-lockfiles.mjs";

const FIELDS = [
  "version",
  "resolved",
  "integrity",
  "license",
  "dependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "engines",
  "bin",
];

/** The shrinkwrap of `pkg`: its dependencies from `lock`, with the workspace `client` as the registry package it becomes. */
export function build(lock, pkg, client) {
  const packages = {
    "": { name: pkg.name, version: pkg.version, license: pkg.license, dependencies: pkg.dependencies, bin: pkg.bin, engines: pkg.engines },
  };
  const queue = Object.keys(pkg.dependencies ?? {});
  while (queue.length > 0) {
    const name = queue.shift();
    const key = `node_modules/${name}`;
    if (packages[key]) continue;
    if (name === client.name) {
      packages[key] = Object.fromEntries(
        Object.entries({
          version: client.version,
          license: client.license,
          dependencies: client.dependencies,
          engines: client.engines,
        }).filter(([, value]) => value !== undefined),
      );
      queue.push(...Object.keys(client.dependencies ?? {}));
      continue;
    }
    const entry = lock.packages[key];
    if (!entry || entry.link || entry.dev) throw new Error(`${name} is not a hoisted runtime package of package-lock.json`);
    if (entry.hasInstallScript) throw new Error(`${name} runs an install script, which no shipped package may`);
    if (Object.keys(lock.packages).some((other) => other.startsWith(`${key}/node_modules/`))) {
      throw new Error(`${name} has nested dependencies in package-lock.json: extend this script before shipping them`);
    }
    packages[key] = Object.fromEntries(FIELDS.filter((field) => field in entry).map((field) => [field, entry[field]]));
    const optionalPeers = entry.peerDependenciesMeta ?? {};
    queue.push(
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.peerDependencies ?? {}).filter((peer) => !optionalPeers[peer]?.optional),
    );
  }
  const sorted = Object.fromEntries(Object.entries(packages).sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b))));
  return { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: sorted };
}

/**
 * The client entry pinned to its registry tarball, or an error when npm serves other files than the ones the tests ran on.
 * `published` downloads that tarball, and gives its integrity and whether it holds the same files.
 */
export function pinClient(entry, { spec, tarball, integrity, localIntegrity, published }) {
  if (!tarball || !integrity) throw new Error(`${spec} is not on npm yet: release the client first`);
  if (integrity !== localIntegrity) {
    const served = published();
    if (served.integrity !== integrity) throw new Error(`${spec}: npm announces ${integrity} and serves ${served.integrity}: pin neither`);
    if (!served.sameFiles)
      throw new Error(`${spec} on npm differs from packages/client, which the MCP tests ran on: release the client from this commit first`);
  }
  const pinned = { ...entry, resolved: tarball, integrity };
  const key = `node_modules/${spec.slice(0, spec.lastIndexOf("@"))}`;
  const problems = npmLockProblems("packages/mcp/npm-shrinkwrap.json", { packages: { [key]: pinned } });
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return pinned;
}

function files(folder) {
  return readdirSync(folder, { recursive: true })
    .map((name) => join(folder, String(name)))
    .filter((path) => statSync(path).isFile())
    .map((path) => [relative(folder, path), readFileSync(path).toString("base64")])
    .sort(([a], [b]) => a.localeCompare(b));
}

/** Whether two package tarballs in `work` hold the same files, byte for byte, whatever their compression. */
export function sameTarballFiles(work, a, b) {
  if (join(work, a) === join(work, b)) throw new Error(`${a} would be compared with itself`);
  const unpack = (tarball, into) => {
    mkdirSync(join(work, into), { recursive: true });
    execFileSync("tar", ["-xzf", join(work, tarball), "-C", join(work, into)]);
    return files(join(work, into));
  };
  return JSON.stringify(unpack(a, "local")) === JSON.stringify(unpack(b, "registry"));
}

if (existsSync(process.argv[1] ?? "") && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const client = readJson("packages/client/package.json");
  const target = join(root, "packages/mcp/npm-shrinkwrap.json");
  const clientKey = `node_modules/${client.name}`;
  const lock = readJson("package-lock.json");
  const wanted = build(lock, readJson("packages/mcp/package.json"), client);
  // The signer depends on no package of this repository, so its tree comes whole from the lockfile.
  const signerTarget = join(root, "packages/signer/npm-shrinkwrap.json");
  const signerWanted = build(lock, readJson("packages/signer/package.json"), client);

  if (process.argv.includes("--check")) {
    const committed = JSON.parse(readFileSync(target, "utf8"));
    const entry = committed.packages?.[clientKey];
    if (entry) {
      delete entry.resolved;
      delete entry.integrity;
    }
    if (JSON.stringify(committed) !== JSON.stringify(wanted)) {
      console.error("packages/mcp/npm-shrinkwrap.json is out of step with package-lock.json: run npm run shrinkwrap and commit it.");
      process.exit(1);
    }
    if (readFileSync(signerTarget, "utf8") !== `${JSON.stringify(signerWanted, null, 2)}\n`) {
      console.error("packages/signer/npm-shrinkwrap.json is out of step with package-lock.json: run npm run shrinkwrap and commit it.");
      process.exit(1);
    }
    console.log(
      `npm-shrinkwrap.json matches package-lock.json: ${Object.keys(wanted.packages).length - 1} packages for taoswap-mcp, ${Object.keys(signerWanted.packages).length - 1} for taoswap-signer.`,
    );
  } else {
    if (process.argv.includes("--pin-client")) {
      const spec = `${client.name}@${client.version}`;
      const npm = (...args) => JSON.parse(execFileSync("npm", args, { cwd: root, encoding: "utf8" }) || "null");
      // The client went out minutes ago, and .npmrc's 14-day min-release-age would hide it from npm pack.
      const fresh = "--min-release-age=0";
      let dist = {};
      try {
        dist = npm("view", spec, "dist.tarball", "dist.integrity", "--json", fresh) ?? {};
      } catch {
        // npm view exits with E404 for a version the registry does not have: pinClient says so.
      }
      const work = mkdtempSync(join(tmpdir(), "taoswap-pin-"));
      try {
        const [local] = npm("pack", "--workspace", "packages/client", "--pack-destination", work, "--json");
        wanted.packages[clientKey] = pinClient(wanted.packages[clientKey], {
          spec,
          tarball: dist["dist.tarball"],
          integrity: dist["dist.integrity"],
          localIntegrity: local.integrity,
          published: () => {
            // npm names both tarballs taoswap-<version>.tgz: in one folder, the published one would replace the local one.
            mkdirSync(join(work, "published"));
            const [served] = npm("pack", spec, "--pack-destination", join(work, "published"), "--json", fresh);
            return { integrity: served.integrity, sameFiles: sameTarballFiles(work, local.filename, join("published", served.filename)) };
          },
        });
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    writeFileSync(target, `${JSON.stringify(wanted, null, 2)}\n`);
    console.log(`Wrote packages/mcp/npm-shrinkwrap.json: ${Object.keys(wanted.packages).length - 1} packages.`);
    writeFileSync(signerTarget, `${JSON.stringify(signerWanted, null, 2)}\n`);
    console.log(`Wrote packages/signer/npm-shrinkwrap.json: ${Object.keys(signerWanted.packages).length - 1} packages.`);
  }
}
