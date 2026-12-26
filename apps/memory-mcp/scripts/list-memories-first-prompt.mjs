#!/usr/bin/env node
/**
 * list-memories-first-prompt.mjs
 * UserPromptSubmit hook: injects up to 20 memories into the conversation, but only on the FIRST
 * prompt of a session: the critical ones, then the pinned set from first-prompt-pins.json (memory-mcp#116),
 * then the most recently updated memories (tagged with one of the eight v2 memory types — context#213 —
 * which the disk-file sync writes as tags). A pins file that cannot be read falls back to recent-only.
 *
 * Replaces a SessionStart "mcp_tool" hook (server=claude-memory, tool=memory_list)
 * that failed outright — MCP tool context does not exist yet at SessionStart.
 * UserPromptSubmit fires after MCP context is available, but has no native
 * "first prompt only" semantics, so this script self-gates via a per-session
 * marker file in the OS tmp dir (cleared on reboot, which is fine — sessions
 * don't survive a reboot either).
 *
 * Receives Claude Code UserPromptSubmit JSON payload on stdin: { session_id, ... }
 * Always exits 0 — never blocks prompt submission.
 *
 * Logs each listed memory to the Worker's recall log (kind first_prompt_list, memory-mcp#20)
 * through ./recall-log.mjs, when MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN are set.
 *
 * Usage (hook):
 *   node ~/repos/agent-memory/apps/memory-mcp/scripts/list-memories-first-prompt.mjs
 *
 * Manual test:
 *   echo '{"session_id":"test"}' | node scripts/list-memories-first-prompt.mjs
 */

import { createClient } from "@supabase/supabase-js";
import { readFileSync, existsSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { postRecallEvents } from "./recall-log.mjs";
import { loadPinnedKeys, selectFirstPromptMemories } from "./first-prompt-selection.mjs";

// The v2 memory types (context#213). A literal copy of src/constants.ts's
// MEMORY_TYPE_VALUES — a plain .mjs script cannot import the TypeScript source.
const MEMORY_TYPE_TAGS = ["fact", "preference", "pattern", "decision", "tension", "question", "methodology", "reference"];

// Load .env (same pattern as scripts/envFile.ts)
try {
  const envPath = join(dirname(import.meta.url.replace(/^file:\/\//, "")), "..", ".env");
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const [k, ...rest] = line.split("=");
    if (k && !k.startsWith("#") && !process.env[k.trim()]) {
      process.env[k.trim()] = rest.join("=").trim().replace(/^["']|["']$/g, "");
    }
  }
} catch {
  // rely on exported env vars
}

// ── Read session_id from stdin ────────────────────────────────────────────────

let sessionId;
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  const payload = raw ? JSON.parse(raw) : {};
  sessionId = payload.session_id;
} catch {
  process.stderr.write("[list-memories-first-prompt] Failed to parse stdin — skipping\n");
  process.exit(0);
}

if (!sessionId) {
  process.stderr.write("[list-memories-first-prompt] No session_id in payload — skipping\n");
  process.exit(0);
}

// ── Gate: only run once per session ──────────────────────────────────────────

const markerPath = join(tmpdir(), `claude-memory-list-${sessionId}`);
if (existsSync(markerPath)) {
  process.exit(0); // already injected this session
}
writeFileSync(markerPath, "", "utf8");

// ── Query Supabase (same tag set sync-files-to-supabase.ts writes) ───────────

const SUPABASE_URL = process.env.LOCAL_SUPABASE_URL ?? process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY =
  process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  process.stderr.write("[list-memories-first-prompt] Missing Supabase credentials — skipping\n");
  process.exit(0);
}

const client = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const TOTAL_CAP = 20;

const { data: criticalRows, error: criticalErr } = await client
  .from("memories")
  .select("key, tags, updated_at, status, stale_after")
  .is("deleted_at", null)
  .contains("tags", ["critical"])
  .order("key", { ascending: true });

if (criticalErr) {
  process.stderr.write(`[list-memories-first-prompt] Supabase error (critical): ${criticalErr.message} — skipping\n`);
  process.exit(0);
}

// memory-mcp#116: the pinned set is reviewed in first-prompt-pins.json. An unreadable or invalid file
// means no pins, and the hook shows recent memories only.
const pinsPath = join(dirname(import.meta.url.replace(/^file:\/\//, "")), "first-prompt-pins.json");
const pinsLoad = loadPinnedKeys(() => readFileSync(pinsPath, "utf8"));
if (pinsLoad.error) {
  process.stderr.write(`[list-memories-first-prompt] pins unreadable, showing recent only: ${pinsLoad.error}\n`);
}

let pinnedRows = [];
if (pinsLoad.keys.length > 0) {
  const { data: foundPins, error: pinsErr } = await client
    .from("memories")
    .select("key, tags, updated_at, status, stale_after")
    .is("deleted_at", null)
    .in("key", pinsLoad.keys);

  if (pinsErr) {
    process.stderr.write(`[list-memories-first-prompt] Supabase error (pinned): ${pinsErr.message} — showing recent only\n`);
  } else {
    const foundByKey = new Map((foundPins ?? []).map((m) => [m.key, m]));
    pinnedRows = pinsLoad.keys.map((key) => foundByKey.get(key)).filter(Boolean);
  }
}

const { data: recentRows, error: recentErr } = await client
  .from("memories")
  .select("key, tags, updated_at, status, stale_after")
  .is("deleted_at", null)
  .overlaps("tags", MEMORY_TYPE_TAGS)
  .not("tags", "cs", '{critical}')
  .order("updated_at", { ascending: false })
  .limit(TOTAL_CAP);

if (recentErr) {
  process.stderr.write(`[list-memories-first-prompt] Supabase error (recent): ${recentErr.message} — skipping\n`);
  process.exit(0);
}

const selected = selectFirstPromptMemories({
  critical: criticalRows ?? [],
  pinned: pinnedRows,
  recent: recentRows ?? [],
  cap: TOTAL_CAP,
});
const { critical, pinned, recent } = selected;

if (critical.length === 0 && pinned.length === 0 && recent.length === 0) {
  process.exit(0);
}

const formatLines = (rows) => rows.map((m) => `- **${m.key}** [${m.tags.join(", ")}] — ${m.updated_at}`).join("\n");
const sections = [];
if (critical.length > 0) {
  sections.push(`${critical.length} critical (always shown):\n\n${formatLines(critical)}`);
}
if (pinned.length > 0) {
  sections.push(`${pinned.length} pinned:\n\n${formatLines(pinned)}`);
}
if (recent.length > 0) {
  sections.push(`${recent.length} recent:\n\n${formatLines(recent)}`);
}

process.stdout.write(`${sections.join("\n\n")}\n`);

// memory-mcp#20: record that this session was shown these memories. Runs after the listing
// is out, and a failure only costs a log line.
const logged = await postRecallEvents({
  env: process.env,
  sessionId,
  keys: [...critical, ...pinned, ...recent].map((m) => m.key),
  kind: "first_prompt_list",
});
if (!logged.ok && logged.reason !== "no Worker configured") {
  process.stderr.write(`[list-memories-first-prompt] recall log skipped: ${logged.reason}\n`);
}
