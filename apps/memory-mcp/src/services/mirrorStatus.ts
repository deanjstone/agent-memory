// Kept free of node imports: tools/memory.ts runs in the Worker too, and only
// type-imports contextMirror so its fs/git code stays out of that bundle.
import type { MirrorResult } from "./contextMirror.js";

export type MirrorStatus = "written" | "written-not-pushed" | "published-not-revealed" | "deferred" | "failed";

// 2026-10-05: a diverged WSL2 vault made every memory_remember report
// "written-not-pushed" for three days while each one was on origin/main.
// Sessions read that as a failed push and went looking for missing files.
export function mirrorStatusOf(result: MirrorResult): MirrorStatus {
  if (!result.ok) return "failed";
  if (result.warning) return "written-not-pushed";
  if (result.revealWarning) return "published-not-revealed";
  return "written";
}
