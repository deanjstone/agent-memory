import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";
import { selectMemoryService } from "./services/backendSelection.js";
import { writeContextMirror, deleteContextMirror, contextVaultPath } from "./services/contextMirror.js";
import { loadVaultTopicList } from "./services/topicList.js";
import { vaultLinkTargets } from "./services/vaultLinkTargets.js";
import { createVaultSourceResolver } from "./services/vaultSourcePages.js";
import { registerSessionIndexTools } from "./tools/sessionIndex.js";
import { registerContextImportTools } from "./tools/contextImport.js";
import { MEMORY_SOURCE_STDIO } from "./constants.js";

// Backend selection is opt-in: without MEMORY_WORKER_URL + MEMORY_WORKER_TOKEN
// this is the same Supabase-backed stdio server it has always been. Setting
// both routes memory through the Worker instead — the same authenticated path
// Claude.ai uses (argus#252, user story 2) — which is only correct once that
// spec's data migration has actually run.
const { service: memoryService, description: backendDescription } = selectMemoryService(process.env);

const server = createServer({
  memoryService,
  mirror: { write: writeContextMirror, delete: deleteContextMirror },
  source: MEMORY_SOURCE_STDIO,
  // Claude Code gives each session its own stdio server and puts the session's id in its
  // environment, so the recall log (memory-mcp#20) can say which session recalled what.
  sessionId: () => process.env.CLAUDE_CODE_SESSION_ID,
  // Read the vault's closed topic list on demand so memory_remember rejects unknown topics (memory-mcp#117).
  loadClosedTopics: () => loadVaultTopicList(),
  // Resolve mirrored SESSIONS/ and ISSUES/ pages on demand (memory-mcp#119).
  resolveSourcePages: () => createVaultSourceResolver(),
  // A related link is written only when its page is in the vault (memory-mcp#183).
  resolveLinkTargets: () => vaultLinkTargets(contextVaultPath()),
});
// Stdio-only: reads the local filesystem, so these are never registered on the CF Workers transport.
registerSessionIndexTools(server, memoryService);
registerContextImportTools(server, memoryService);
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`argus-memory-mcp running in stdio mode (memory via ${backendDescription})`);
