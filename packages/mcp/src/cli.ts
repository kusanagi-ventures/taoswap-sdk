#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer, defaultClient, MIN_MAX_CHARS, VERSION } from "./server.ts";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}
if (args.includes("--help") || args.length > 0) {
  console.log(`taoswap-mcp ${VERSION}: MCP server for the Taoswap Bittensor API (https://api.taoswap.org), over stdio.

Usage: npx -y taoswap-mcp@latest

Environment: TAOSWAP_MCP_MAX_CHARS caps the length of a tool answer (40000 by default, ${MIN_MAX_CHARS} at least).`);
  process.exit(args.includes("--help") ? 0 : 2);
}

const rawMaxChars = process.env.TAOSWAP_MCP_MAX_CHARS?.trim() ?? "";
const maxChars = rawMaxChars === "" ? undefined : Number(rawMaxChars);
if (maxChars !== undefined && (!Number.isInteger(maxChars) || maxChars < MIN_MAX_CHARS)) {
  console.error(`taoswap-mcp: TAOSWAP_MCP_MAX_CHARS must be a whole number of characters, ${MIN_MAX_CHARS} or more: got ${rawMaxChars}`);
  process.exit(2);
}
const client = defaultClient();
serveStdio(() => createServer({ client, ...(maxChars ? { maxChars } : {}) }), {
  onerror: (error) => console.error(`taoswap-mcp: ${error.message}`),
});
