// The one snapshot renderer (argus#570): memory_snapshot and
// scripts/sync-snapshot.ts both render through it, and differ only in the
// header they pass. test/node/snapshot.test.ts holds the output of both, as
// captured before they were merged.
//
// Imports nothing: tsconfig.shared.json compiles this source a second time
// into dist/scripts/snapshot.js, a sibling of sync-snapshot. That is also why
// it takes a structural row type rather than importing src/types.ts's Memory.

export interface SnapshotRow {
  readonly key: string;
  readonly content: string;
  readonly tags: readonly string[];
}

// Rows grouped under their first tag (`## tag`), groups sorted, rows in the
// order given.
export function renderSnapshot(rows: readonly SnapshotRow[], header: string): string {
  if (!rows.length) return `${header}_No memories stored._\n`;

  let md = header;
  for (const [group, items] of [...groupByFirstTag(rows).entries()].sort()) {
    md += `## ${group}\n\n`;
    for (const row of items) {
      md += `### ${row.key}\n\n${offsetHeadings(row.content)}\n\n`;
      if (row.tags.length > 1) {
        md += `_Tags: ${row.tags.join(", ")}_ \n\n`;
      }
      md += `---\n\n`;
    }
  }
  return md;
}

function groupByFirstTag(rows: readonly SnapshotRow[]): Map<string, SnapshotRow[]> {
  const groups = new Map<string, SnapshotRow[]>();
  for (const row of rows) {
    const group = row.tags[0] ?? "general";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(row);
  }
  return groups;
}

// Bump all heading levels in content down by 2 so they don't conflict with
// snapshot section headers (## group) or memory headers (### key).
// Skips lines inside fenced code blocks to avoid corrupting bash comments etc.
function offsetHeadings(text: string): string {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^(`{3,}|~{3,})/.test(line)) { inFence = !inFence; return line; }
      if (inFence) return line;
      return line.replace(/^(#{1,6}) /, (_, hashes: string) =>
        "#".repeat(Math.min(hashes.length + 2, 6)) + " "
      );
    })
    .join("\n");
}
