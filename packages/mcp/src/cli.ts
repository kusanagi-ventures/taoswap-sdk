#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { appOrigin, createServer, defaultClient, VERSION } from "./server.ts";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}
if (args.includes("--help") || args.length > 0) {
  console.log(`taoswap-mcp ${VERSION}: MCP server for the Taoswap Bittensor API (https://api.taoswap.org), over stdio.

Usage: npx -y taoswap-mcp@latest

Environment:
  TAOSWAP_MCP_MAX_CHARS caps the length of a tool answer (40000 by default).
  TAOSWAP_APP_URL is the https origin that prepared links open (https://taoswap.org by default).`);
  process.exit(args.includes("--help") ? 0 : 2);
}

const maxChars = Number(process.env.TAOSWAP_MCP_MAX_CHARS ?? "") || undefined;
let appUrl: string;
try {
  appUrl = appOrigin(process.env.TAOSWAP_APP_URL);
} catch (caught) {
  console.error(`taoswap-mcp: ${caught instanceof Error ? caught.message : String(caught)}`);
  process.exit(2);
}
const client = defaultClient();
serveStdio(() => createServer({ client, appUrl, ...(maxChars ? { maxChars } : {}) }), {
  onerror: (error) => console.error(`taoswap-mcp: ${error.message}`),
});
