import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { collectContextFilesToImport } from "../services/contextImport.js";
import type { MemoryService } from "../types.js";
import { DEFAULT_CAIRN_IMPORT_LIMIT, MAX_CAIRN_IMPORT_LIMIT, MEMORY_TYPE_VALUES } from "../constants.js";

// structuredContent requires an index signature — cast at return sites
type SC = Record<string, unknown>;

// Stdio-only: reads the local cairn vault from the filesystem.
// Never register this on the CF Workers transport (src/worker.ts) — no filesystem access there.
// Writes go through `service` — the backend the entrypoint selected — never a
// backend module directly, or this tool would split from the rest on a backend switch.
export function registerContextImportTools(server: McpServer, service: MemoryService): void {
  server.registerTool(
    "memory_import_context",
    {
      title: "Import cairn vault",
      description: `One-time/incremental bulk import of the local cairn vault's existing memory files (~/cairn/MEMORY/*.md) into the memory store, seeding the type taxonomy from each file's frontmatter (name/description/metadata.type).

Incremental — tracks per-file mtime/size in a local state file, so only new or changed files are reprocessed on repeat calls. Skips files missing a recognized frontmatter type rather than guessing.

Args:
  - type (string?): Only import files whose frontmatter type matches (${MEMORY_TYPE_VALUES.join("/")})
  - limit (number): Max changed files to process this call (default ${DEFAULT_CAIRN_IMPORT_LIMIT}, max ${MAX_CAIRN_IMPORT_LIMIT})

Returns: Counts of files scanned/changed/imported, plus any skipped file paths (missing/unrecognized frontmatter).`,
      inputSchema: z.object({
        type: z.enum(MEMORY_TYPE_VALUES).optional().describe("Only import files of this type"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_CAIRN_IMPORT_LIMIT)
          .default(DEFAULT_CAIRN_IMPORT_LIMIT)
          .describe("Max changed files to process this call"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ type, limit }) => {
      const result = await collectContextFilesToImport({ typeFilter: type, limit });

      for (const record of result.records) {
        await service.upsertMemory(record.key, record.content, record.tags, record.type);
      }

      const skippedNote = result.skipped.length
        ? ` Skipped ${result.skipped.length} file(s) with missing/unrecognized frontmatter.`
        : "";
      const text = `Scanned ${result.filesScanned} file(s), ${result.filesChanged} changed, imported ${result.memoriesImported} memor${result.memoriesImported === 1 ? "y" : "ies"} into memory.${skippedNote}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          filesScanned: result.filesScanned,
          filesChanged: result.filesChanged,
          memoriesImported: result.memoriesImported,
          keys: result.records.map((r) => r.key),
          skipped: result.skipped,
        } as SC,
      };
    }
  );
}
