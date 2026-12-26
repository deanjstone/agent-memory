// Snapshot rows and the markdown both renderers produced for them BEFORE
// argus#570 merged memory_snapshot and scripts/sync-snapshot.ts onto one
// renderer. The expected strings were captured from the old code (memory.ts's
// buildSnapshot and sync-snapshot.ts's inline loop) and must not change.
//
// The rows cover what the renderer actually decides: group order (sorted by
// first tag, not input order), an untagged row falling into "general", the
// multi-tag footer, heading offset clamped at h6, and fenced blocks (``` and
// ~~~) left alone.
import type { Memory } from "../../../src/types.js";

function row(key: string, tags: string[], content: string): Memory {
  return {
    id: `id-${key}`,
    key,
    content,
    tags,
    type: null,
    created_at: "2026-10-01T00:00:00.000Z",
    updated_at: "2026-10-01T00:00:00.000Z",
  };
}

export const SNAPSHOT_ROWS: Memory[] = [
  row("zeta/one", ["zeta"], "Plain body."),
  row("alpha/two", ["alpha", "extra", "more"], "# Title\n\n## Sub\n\n##### Deep\n\n###### Deepest\n\nText #not-a-heading"),
  row("untagged", [], "No tags at all."),
  row("alpha/one", ["alpha"], "```bash\n# a bash comment\n```\n\n# After fence\n\n~~~\n## tilde fenced\n~~~\n#NoSpace"),
  row("zeta/two", ["zeta", "x"], ""),
];

// memory_snapshot's header (src/constants.ts SNAPSHOT_HEADER).
export const TOOL_SNAPSHOT_GOLDEN =
  "# Claude Memory Snapshot\n\n> Auto-generated. Do not edit manually — use the memory MCP tools.\n\n## alpha\n\n### alpha/two\n\n### Title\n\n#### Sub\n\n###### Deep\n\n###### Deepest\n\nText #not-a-heading\n\n_Tags: alpha, extra, more_ \n\n---\n\n### alpha/one\n\n```bash\n# a bash comment\n```\n\n### After fence\n\n~~~\n## tilde fenced\n~~~\n#NoSpace\n\n---\n\n## general\n\n### untagged\n\nNo tags at all.\n\n---\n\n## zeta\n\n### zeta/one\n\nPlain body.\n\n---\n\n### zeta/two\n\n\n\n_Tags: zeta, x_ \n\n---\n\n";
export const TOOL_SNAPSHOT_EMPTY_GOLDEN =
  "# Claude Memory Snapshot\n\n> Auto-generated. Do not edit manually — use the memory MCP tools.\n\n_No memories stored._\n";

// sync-snapshot.ts's header carries a run timestamp; the test replaces it with
// SCRIPT_TIMESTAMP before comparing.
export const SCRIPT_TIMESTAMP = "2026-01-01T00:00:00.000Z";
export const SCRIPT_SNAPSHOT_GOLDEN =
  "# Claude Memory Snapshot\n\n> Auto-generated 2026-01-01T00:00:00.000Z. Edit via memory MCP tools.\n\n## alpha\n\n### alpha/two\n\n### Title\n\n#### Sub\n\n###### Deep\n\n###### Deepest\n\nText #not-a-heading\n\n_Tags: alpha, extra, more_ \n\n---\n\n### alpha/one\n\n```bash\n# a bash comment\n```\n\n### After fence\n\n~~~\n## tilde fenced\n~~~\n#NoSpace\n\n---\n\n## general\n\n### untagged\n\nNo tags at all.\n\n---\n\n## zeta\n\n### zeta/one\n\nPlain body.\n\n---\n\n### zeta/two\n\n\n\n_Tags: zeta, x_ \n\n---\n\n";
export const SCRIPT_SNAPSHOT_EMPTY_GOLDEN =
  "# Claude Memory Snapshot\n\n> Auto-generated 2026-01-01T00:00:00.000Z. Edit via memory MCP tools.\n\n_No memories stored._\n";
