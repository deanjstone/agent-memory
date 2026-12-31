import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerMemoryTools, type RegisterMemoryToolsOptions } from "./tools/memory.js";
import { registerKnowledgeResources } from "./resources/knowledge.js";
import type { MemoryService } from "./types.js";

export interface CreateServerOptions {
  // Data layer for the memory tools — required, no default (see
  // tools/memory.ts's RegisterMemoryToolsOptions.service for why). src/index.ts
  // passes services/supabase.js's exports; src/worker.ts passes services/d1.js's.
  memoryService: MemoryService;
  // cairn disk-mirror write/delete functions; passing them enables the mirror
  // write path — stdio transport only, never in src/worker.ts. See
  // RegisterMemoryToolsOptions.mirror for why these are injected rather than
  // imported here, and docs/decisions/adr-002-mcp-dual-write-path.md.
  mirror?: RegisterMemoryToolsOptions["mirror"];
  // Provenance tag memory_remember stamps on what this transport writes —
  // see RegisterMemoryToolsOptions.source (argus#377).
  source: string;
  // See RegisterMemoryToolsOptions.sessionId (memory-mcp#20). Stdio only.
  sessionId?: () => string | undefined;
  // See RegisterMemoryToolsOptions.loadClosedTopics (memory-mcp#117). Stdio only.
  loadClosedTopics?: RegisterMemoryToolsOptions["loadClosedTopics"];
  // See RegisterMemoryToolsOptions.resolveSourcePages (memory-mcp#119). Stdio only.
  resolveSourcePages?: RegisterMemoryToolsOptions["resolveSourcePages"];
  // See RegisterMemoryToolsOptions.resolveLinkTargets (memory-mcp#183). Stdio only.
  resolveLinkTargets?: RegisterMemoryToolsOptions["resolveLinkTargets"];
}

export function createServer(options: CreateServerOptions): McpServer {
  const server = new McpServer({
    name: "argus-memory-mcp-server",
    version: "1.0.0",
  });
  registerMemoryTools(server, {
    service: options.memoryService,
    mirror: options.mirror,
    source: options.source,
    sessionId: options.sessionId,
    loadClosedTopics: options.loadClosedTopics,
    resolveSourcePages: options.resolveSourcePages,
    resolveLinkTargets: options.resolveLinkTargets,
    deferredMirrorKeys: new Set<string>(),
  });
  registerKnowledgeResources(server);
  return server;
}
