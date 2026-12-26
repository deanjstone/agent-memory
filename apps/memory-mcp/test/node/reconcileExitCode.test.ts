// memory-mcp#120: a failed timer run exits non-zero, so systemd shows it failed. The SessionStart
// hook runs the same script without --strict and must keep exiting 0.
import { describe, expect, it } from "vitest";
import { reconcileExitCode } from "../../src/services/reconcileLog.js";
import type { ReconcileResult } from "../../src/services/contextReconciler.js";

const failed: ReconcileResult = { ok: false, error: "the mirror commit was held" };
const clean: ReconcileResult = {
  ok: true,
  scanned: 1,
  written: 1,
  deleted: 0,
  stamped: 0,
  conflicts: [],
  diverged: [],
  refused: [],
  outstanding: [],
  committed: true,
  lastUpdatedAt: null,
};

describe("reconcileExitCode (memory-mcp#120)", () => {
  it("exits 1 for a failed run under --strict, so the timer's unit is marked failed", () => {
    expect(reconcileExitCode(failed, true)).toBe(1);
  });

  it("exits 0 for a failed run without --strict, as the SessionStart hook requires", () => {
    expect(reconcileExitCode(failed, false)).toBe(0);
  });

  it("exits 0 for a clean run, strict or not", () => {
    expect(reconcileExitCode(clean, true)).toBe(0);
    expect(reconcileExitCode(clean, false)).toBe(0);
  });
});
