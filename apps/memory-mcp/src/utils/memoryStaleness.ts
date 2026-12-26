export interface MemoryLifecycleFields {
  status?: string | null;
  stale_after?: string | null;
}

export function isMemoryOutOfDate(memory: MemoryLifecycleFields, now = new Date()): boolean {
  if (["stale", "superseded", "deprecated"].includes(memory.status?.toLowerCase() ?? "")) return true;
  if (memory.stale_after == null || memory.stale_after.trim() === "") return false;

  const staleAt = Date.parse(memory.stale_after);
  return !Number.isFinite(staleAt) || now.getTime() >= staleAt;
}
