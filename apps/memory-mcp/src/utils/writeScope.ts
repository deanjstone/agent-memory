// memory-mcp#9: what a request carrying MCP_WRITE_TOKEN may ask /mcp for.
//
// An allowlist over the JSON-RPC body, checked before the MCP handler sees it:
// the handshake (`initialize`, `ping`, `notifications/*`), `tools/list`, and
// `tools/call` of `memory_remember`. Anything else, an unparseable body and a
// batch with one disallowed message in it, is refused whole. Every memory read
// and `memory_forget` is therefore unreachable with this token.

const ALLOWED_TOOL = "memory_remember";
const ALLOWED_METHODS = new Set(["initialize", "ping", "tools/list"]);

function messageAllowed(message: unknown): boolean {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (typeof method !== "string") return false;
  if (ALLOWED_METHODS.has(method) || method.startsWith("notifications/")) return true;
  if (method !== "tools/call") return false;
  const name = typeof params === "object" && params !== null ? (params as { name?: unknown }).name : undefined;
  return name === ALLOWED_TOOL;
}

/** True only when every JSON-RPC message in `body` is one the write token may send. */
export function writeTokenAllows(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (Array.isArray(parsed)) return parsed.length > 0 && parsed.every(messageAllowed);
  return messageAllowed(parsed);
}
