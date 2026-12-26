// Plans the restore of the rows the store link repoint wrote (memory-mcp#185).
// Pure: the repoint's journal (each row's body before the write) and its
// after-log (the updated_at each write left) in, the rewrites out. The I/O lives
// in restore-repointed-rows.ts.
export interface JournalRow {
  key: string;
  id: string;
  /** The row's body before the repoint. */
  content: string;
  /** The row's content_hash before the repoint; null for a row that had none. */
  contentHash: string | null;
  /** The row's updated_at before the repoint. */
  updatedAt: string;
}

export interface AppliedRow {
  key: string;
  /** The updated_at the repoint's write left on the row. */
  updatedAtAfter: string;
}

export interface RestoreWrite {
  key: string;
  /** Compare-and-set: the restore applies only while the row still carries this. */
  expectedUpdatedAt: string;
  content: string;
}

export function planRestore(journal: readonly JournalRow[], applied: readonly AppliedRow[]): RestoreWrite[] {
  const lastAfter = new Map<string, string>();
  for (const entry of applied) lastAfter.set(entry.key, entry.updatedAtAfter);
  const writes: RestoreWrite[] = [];
  for (const row of journal) {
    const expectedUpdatedAt = lastAfter.get(row.key);
    if (expectedUpdatedAt === undefined) continue;
    writes.push({ key: row.key, expectedUpdatedAt, content: row.content });
  }
  return writes;
}
