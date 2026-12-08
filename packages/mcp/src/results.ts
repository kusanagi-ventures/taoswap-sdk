import type { CallToolResult } from "@modelcontextprotocol/server";
import { TaoswapError } from "taoswap";

/** A result carrying `structuredContent`, with the same object JSON-encoded as its text, as ChatGPT reads search and fetch. */
export function structured(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

export function text(body: string): CallToolResult {
  return { content: [{ type: "text", text: body }] };
}

export function error(body: string): CallToolResult {
  return { content: [{ type: "text", text: body }], isError: true };
}

/** The chain of causes under an error, such as the socket error under a failed fetch. */
function causes(caught: unknown): string {
  const chain: string[] = [];
  let current = caught instanceof Error ? caught.cause : undefined;
  for (let depth = 0; current !== undefined && current !== null && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    chain.push(
      current instanceof Error ? `${current.name}: ${current.message}${typeof code === "string" ? ` (${code})` : ""}` : String(current),
    );
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain.join("; caused by ");
}

export function failure(caught: unknown, url: string): CallToolResult {
  const cause = causes(caught);
  if (caught instanceof TaoswapError) {
    const lines = [`Failed: ${caught.message}`];
    if (cause) lines.push(`Cause: ${cause}`);
    if (caught.detail !== null && caught.detail !== undefined) lines.push(`detail: ${JSON.stringify(caught.detail)}`);
    if (caught.status === 410) {
      lines.push(
        `This operation was removed from the API. ${caught.replacement ? `Its replacement is ${caught.replacement}.` : "It has no replacement."} Update the server with npx -y taoswap-mcp@latest, and move code to the replacement.`,
      );
    }
    if (caught.code === "RATE_LIMITED") lines.push(`Rate limited: wait ${caught.retryAfter ?? 1} seconds or more before the next call.`);
    return error(lines.join("\n"));
  }
  return error(`GET ${url} failed: ${caught instanceof Error ? caught.message : String(caught)}${cause ? `\nCause: ${cause}` : ""}`);
}
