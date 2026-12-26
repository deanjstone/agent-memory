#!/usr/bin/env node
/**
 * reconcile.ts
 * Store→files reconciler (ADR-005, argus#322) — the symmetric counterpart to
 * sync-files-to-supabase.ts.
 *
 * That script keeps the store current with what is on disk. This one keeps disk
 * current with what is in the store, which is the only way a memory written by
 * a client with no filesystem — the CF Worker, and through it apps/vault-agent —
 * ever reaches the vault's memory directory (~/cairn/MEMORY/) and git.
 *
 * Two triggers, per ADR-005 decision 3:
 *   - the SessionStart hook, so a session begins with disk in step with the store
 *   - a `systemd --user` timer (~15-30 min), catching writes made while no
 *     Claude Code session is running at all
 *
 * Env vars:
 *   MEMORY_WORKER_URL + MEMORY_WORKER_TOKEN  route through the Worker (both or neither)
 *   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (or the LOCAL_* pair) otherwise
 *   CAIRN_VAULT_PATH                       optional override, defaults to ~/cairn
 *   CAIRN_RECONCILE_STATE_FILE             optional override of the durable marker
 */

import { selectMemoryService } from "./services/backendSelection.js";
import { reconcileContextMirror } from "./services/contextReconciler.js";
import { auditMirrorReachability } from "./services/mirrorReachability.js";
import { reconcileExitCode, reconcileLogLines } from "./services/reconcileLog.js";
import { loadEnvFile } from "./utils/envFile.js";

loadEnvFile(new URL("../.env", import.meta.url));

const { service, description: backendDescription } = selectMemoryService(process.env);

const stamp = new Date().toISOString();

// Read-only: report which store rows have no mirror file this reconciler can
// reach, and exit (argus#380). It reports, it never repairs — a repair is a
// write, and writes go through the run below.
if (process.argv.includes("--audit")) {
  const audit = await auditMirrorReachability({ service });
  console.log(
    `[${stamp}] memory-reconcile audit: ${audit.scanned} typed row(s), ` +
      `${audit.resolvable.length} reachable only by frontmatter name, ` +
      `${audit.unreachable.length} unreachable`
  );
  for (const r of audit.resolvable) {
    console.log(`  name-resolved  ${r.key} -> ${r.page} (derives ${r.derived})`);
  }
  for (const u of audit.unreachable) {
    console.log(`  UNREACHABLE    ${u.key} -> no page; would create ${u.derived}`);
  }
  process.exit(0);
}

const result = await reconcileContextMirror({ service });

const { stdout, stderr } = reconcileLogLines(result, stamp, backendDescription);
for (const line of stdout) console.log(line);
for (const line of stderr) console.error(line);

// Exit 0 unless --strict (the systemd timer) and the run failed: a SessionStart hook must never
// block a session from starting. A failure is reported on stderr and retried by the next trigger;
// the durable marker means nothing is lost by a skipped run.
process.exit(reconcileExitCode(result, process.argv.includes("--strict")));
