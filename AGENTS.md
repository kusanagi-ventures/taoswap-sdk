# Taoswap SDK: agent instructions

Shared by Claude Code and Codex; `CLAUDE.md` is a symlink to this file. Public repository: everything here ships to npm, PyPI and GitHub as written.

## Layout

- `openapi/`: `taoswap-api.json` (the schema copy every package builds from), `manifest.json` (the stable operations and who calls each), `refresh.mjs` (one request), `check-manifest.mjs`, `diff-operations.mjs` (the refresh pull request's summary).
- `packages/client/` (npm `taoswap`, no runtime dependency): `src/schema.ts` is generated (`npm run generate`), never edited, and imported for its types only; the wrapper is `client.ts`, `pacer.ts`, `errors.ts`.
- `packages/mcp/` (npm `taoswap-mcp`): `createServer()` in `server.ts` builds a transport-free server, `cli.ts` serves it over stdio, `tools.ts` holds the named tools. `npm-shrinkwrap.json` is the tree `npx` installs, written from the root lockfile by `scripts/shrinkwrap.mjs`.
- `python/` (PyPI `taoswap`), `examples/`, `snippets/`, `scripts/check-lockfiles.mjs`, `.github/` (workflows and `CODEOWNERS`).

## Commands

```sh
npm ci                     # .npmrc: ignore-scripts, save-exact, min-release-age=14
npm run lint && npm run build && npm run typecheck && npm test
npm run check-manifest && npm run check-lockfiles && npm run check-shrinkwrap
cd python && uv sync --locked && uv run ruff check && uv run ruff format --check && uv run mypy && uv run pytest && uv build
TAOSWAP_LIVE=1 npm run test:live      # and TAOSWAP_LIVE=1 uv run pytest tests/test_live.py: a few requests each
```

`npm test` builds first, since `ignore-scripts` skips `pre` scripts: the MCP tests import the built client and launch `dist/cli.js`. It then runs the tests of the scripts in `openapi/`, `scripts/` and `packages/mcp/scripts/`.

## Rules

- Never call `api.taoswap.org` in a loop or from a unit test: its per-IP limits ban the address for 5 minutes, doubling at each repeat up to an hour. Unit tests mock HTTP (`fetch` option, `httpx.MockTransport`); live tests run only under `TAOSWAP_LIVE=1`.
- Schema change: `npm run refresh-schema`, `npm run generate`, `npm run build`, `npm run check-manifest`, then the tests. The daily workflow does the same and opens a pull request.
- Named MCP tools and Python methods call only operations of `openapi/manifest.json`; a new one adds its manifest entry, and both packages' tests compare their names against it.
- Dependencies: exact pins, lockfiles committed, no install scripts, nothing newer than two weeks (`min-release-age`, `exclude-newer`), every source on registry.npmjs.org or PyPI (`check-lockfiles`). Add a runtime dependency only when the standard library or the existing ones cannot do the job: a compromised package under a trading brand is the worst outcome. After a lockfile change, `npm run shrinkwrap` rewrites the MCP shrinkwrap, which CI compares with the lockfile.
- A version bump changes, together: `package.json` and the `VERSION` constant of each npm package, both versions in `packages/mcp/server.json` and its `taoswap` dependency, `pyproject.toml` and `__version__`, then `npm run shrinkwrap`. Tests and `check-shrinkwrap` check they agree.
- Releases run only from the tag workflows (npm provenance, PyPI trusted publishing) on a commit of `main`; never publish from a workstation. Release the client before the MCP server that depends on it: the MCP build pins the published client in its shrinkwrap, and stops when npm serves other client files than the ones its tests ran on.
- Workflows use GitHub's own `actions/*` only, pinned by commit SHA, since the organisation allows no other; uv comes from `.github/uv-requirements.txt`, pinned by hash, and PyPI uploads go through `uv publish --trusted-publishing always`.
- Each release environment (`npm`, `pypi`, `mcp-registry`) needs required reviewers and a deployment tag rule (`npm-taoswap-v*` and `npm-taoswap-mcp-v*`, `pypi-taoswap-v*`, `npm-taoswap-mcp-v*`), so a tag alone publishes nothing. Only the build jobs run the project's code, and they hold no OIDC token.
- `openapi/taoswap-api.json` changes only through the daily refresh pull request (branch `schema-refresh`): CI's `schema-copy` job fails any other pull request that touches it, so branch protection on `main` must list it as a required status check. The refresh opens its pull request with `GITHUB_TOKEN`, which starts no workflow: close and reopen it so CI runs before the merge.
- `.github/CODEOWNERS` names the team `@kusanagi-ventures/maintainers`, which needs write access to the repository for its reviews to count.
- Plain English; no em or en dash as punctuation. Comments give a non-obvious reason only. The MCP `server.json` description stays within 100 characters.
