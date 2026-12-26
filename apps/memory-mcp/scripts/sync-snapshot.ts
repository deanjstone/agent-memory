#!/usr/bin/env node
/**
 * sync-snapshot.ts
 * Pulls all memories from the memory store and writes a markdown snapshot to
 * ~/.claude/memory-snapshot.md for use as a local CLAUDE.md replica.
 *
 * Which backend it reads is memoryStore.ts's decision (argus#252) — Supabase
 * unless MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN are both set.
 *
 * Env vars required:
 *   MEMORY_WORKER_URL + MEMORY_WORKER_TOKEN   (Worker, post-cutover)
 *   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY  (or LOCAL_ equivalents)
 *   SNAPSHOT_DEST  (optional, defaults to ~/.claude/memory-snapshot.md)
 */

import { createMemoryStore, type Memory } from './memoryStore.js';
// Siblings at runtime, not ../src/utils/*.js: see sync-files-to-supabase.ts.
import { loadEnvFile } from './envFile.js';
import { renderSnapshot } from './snapshot.js';
import { writeFileSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

loadEnvFile(new URL('../.env', import.meta.url));

const store = createMemoryStore(process.env);
if (!store) {
  console.error(
    'ERROR: set MEMORY_WORKER_URL + MEMORY_WORKER_TOKEN, or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (or LOCAL_ equivalents)'
  );
  process.exit(1);
}

let memories: Memory[];
try {
  // getAllMemories already filters soft-deleted rows and orders by tags, key —
  // the same query this script used to issue by hand.
  memories = await store.getAllMemories(1000);
} catch (err) {
  console.error('ERROR fetching memories:', (err as Error).message);
  process.exit(1);
}

// The same renderer as memory_snapshot; only the header differs.
const md = renderSnapshot(
  memories,
  `# Claude Memory Snapshot\n\n> Auto-generated ${new Date().toISOString()}. Edit via memory MCP tools.\n\n`
);

const dest = process.env['SNAPSHOT_DEST'] ?? join(homedir(), '.claude', 'memory-snapshot.md');
mkdirSync(dirname(dest), { recursive: true });
writeFileSync(dest, md, 'utf8');
console.log(
  `[${new Date().toISOString()}] Snapshot written: ${dest} (${memories.length} memories, via ${store.backend})`
);
