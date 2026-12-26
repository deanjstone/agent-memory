// The lines `pnpm run reconcile` prints for one run, kept apart from the
// script so a test can assert on what a run actually logs (argus#776).
import type { ReconcileResult } from "./contextReconciler.js";

export interface ReconcileLogLines {
  stdout: string[];
  stderr: string[];
}

export function reconcileLogLines(result: ReconcileResult, stamp: string, backendDescription: string): ReconcileLogLines {
  if (!result.ok) {
    return { stdout: [], stderr: [`[${stamp}] memory-reconcile: FAILED (${backendDescription}) — ${result.error}`] };
  }
  const parts = [
    `${result.scanned} scanned`,
    `${result.written} written`,
    `${result.deleted} deleted`,
    `${result.stamped} stamped`,
    result.committed ? "committed" : "no commit",
  ];
  return {
    stdout: [`[${stamp}] memory-reconcile: ${parts.join(", ")} (${backendDescription})`],
    stderr: result.warning ? [`[${stamp}] memory-reconcile: ${result.warning}`] : [],
  };
}

// The exit status of one run. The SessionStart hook runs the reconciler without `strict` and must
// never block a session, so it exits 0. The systemd timer passes --strict: a run that failed then
// exits 1 and its unit shows failed, instead of the failure living only in the journal (memory-mcp#120).
export function reconcileExitCode(result: ReconcileResult, strict: boolean): number {
  return strict && !result.ok ? 1 : 0;
}
