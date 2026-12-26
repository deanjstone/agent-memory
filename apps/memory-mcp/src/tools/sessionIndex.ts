import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { collectSessionsToIndex } from "../services/sessionIndex.js";
import type { MemoryService } from "../types.js";
import { SESSION_TAG, DEFAULT_SESSION_INDEX_LIMIT, MAX_SESSION_INDEX_LIMIT } from "../constants.js";

// structuredContent requires an index signature — cast at return sites
type SC = Record<string, unknown>;

// Stdio-only: reads local Claude Code session transcripts from the filesystem.
// Never register this on the CF Workers transport (src/worker.ts) — no filesystem access there.
// Writes go through `service` — the backend the entrypoint selected — never a
// backend module directly, or this tool would split from the rest on a backend switch.
export function registerSessionIndexTools(server: McpServer, service: MemoryService): void {
  server.registerTool(
    "memory_index_sessions",
    {
      title: "Index sessions",
      description: `Scan local Claude Code session transcripts (~/.claude/projects/*/*.jsonl) and store condensed, searchable summaries as memories tagged "${SESSION_TAG}".

Incremental — tracks per-file mtime/size in a local state file, so only new or changed transcripts are reprocessed on repeat calls.

Args:
  - projectFilter (string?): Only index transcripts whose project directory name contains this substring
  - limit (number): Max changed sessions to process this call (default ${DEFAULT_SESSION_INDEX_LIMIT}, max ${MAX_SESSION_INDEX_LIMIT})

Returns: Counts of files scanned/changed and sessions indexed. Indexed sessions are then searchable via memory_search / memory_list (tag: "${SESSION_TAG}").`,
      inputSchema: z.object({
        projectFilter: z.string().optional().describe("Filter transcripts by project directory substring"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_SESSION_INDEX_LIMIT)
          .default(DEFAULT_SESSION_INDEX_LIMIT)
          .describe("Max changed sessions to process this call"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ projectFilter, limit }) => {
      const result = await collectSessionsToIndex({ projectFilter, limit });

      for (const session of result.sessions) {
        await service.upsertMemory(session.key, session.content, [SESSION_TAG]);
      }

      const text = `Scanned ${result.filesScanned} transcript(s), ${result.filesChanged} changed, indexed ${result.sessionsIndexed} session(s) into memory.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          filesScanned: result.filesScanned,
          filesChanged: result.filesChanged,
          sessionsIndexed: result.sessionsIndexed,
          keys: result.sessions.map((s) => s.key),
        } as SC,
      };
    }
  );
}
