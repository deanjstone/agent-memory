// Secrets (wrangler secret put in a later live-provisioning phase), not
// wrangler.jsonc bindings, so they aren't in the generated
// worker-configuration.d.ts. Augmenting both the bare global Env and the
// namespaced Cloudflare.Env — same pattern as apps/email-mcp/src/env.d.ts.
interface McpServerSecrets {
  MCP_AUTH_TOKEN?: string;
  /** Read-only bearer for browser clients: authorises /api/listMemories and /api/searchMemories only. Unset or empty disables it. */
  MCP_READ_TOKEN?: string;
  /** Write-only bearer for /mcp (memory-mcp#9): may call memory_remember and nothing else. Unset or empty disables it. */
  MCP_WRITE_TOKEN?: string;
  /** Dev-only, from .dev.vars: "1" serves /mcp unauthenticated on a loopback host when MCP_AUTH_TOKEN is unset. */
  MCP_DEV_ALLOW_UNAUTHENTICATED?: string;
  /** argus#1056: AI Gateway id for the Workers AI embedding calls. Unset or blank calls Workers AI directly. */
  AI_GATEWAY_ID?: string;
}

declare global {
  interface Env extends McpServerSecrets {}
  namespace Cloudflare {
    interface Env extends McpServerSecrets {}
  }
}

export {};
