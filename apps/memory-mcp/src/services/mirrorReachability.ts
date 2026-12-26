// Which store rows have no mirror file the reconciler can reach (argus#380).
//
// A row is reachable when the reconciler will write it to the page that is
// actually on disk. Two ways that fails:
//
//   - no page at all, so a file-based read — grep over the vault, the scope
//     signal, file-based recall — cannot see the memory however long it waits;
//   - a page under a name the derivation no longer produces, so the next write
//     creates a near-identical duplicate and the real page is never updated
//     again.
//
// The second is the one that hid: `example-page-any` has a mirror on disk
// as example_legacy_page.md, indexed and readable, and nothing about it
// looks wrong until a write lands beside it.
//
// Read-only. This reports, it never repairs — a repair is a write, and writes
// go through the reconciler.
import path from "node:path";
import { readFile } from "node:fs/promises";
import type { Memory, MemoryType } from "../types.js";
import { contextMemoryReadDirs, findPagesNamed, mirrorFileNameFor } from "./contextMirror.js";
import { readFrontmatter } from "../utils/frontmatter.js";

export interface ReachabilityAudit {
  /** Typed rows considered. Untyped rows have no mirror file by design. */
  scanned: number;
  /** Rows whose page is found only by frontmatter name, not by the derived filename. */
  resolvable: { key: string; derived: string; page: string }[];
  /** Rows with no page, or an ambiguous one a write cannot safely pick. */
  unreachable: { key: string; derived: string }[];
}

async function pageOfType(name: string, type: MemoryType): Promise<string[]> {
  const hits = await findPagesNamed(name).catch(() => []);
  const typed: string[] = [];
  for (const hit of hits) {
    const contents = await readFile(hit, "utf8").catch(() => null);
    if (contents !== null && readFrontmatter(contents).scalar("type") === type) typed.push(hit);
  }
  return typed;
}

export async function auditMirrorReachability(opts: {
  service: { getAllMemories(limit?: number): Promise<Memory[]> };
  storeLimit?: number;
}): Promise<ReachabilityAudit> {
  const rows = await opts.service.getAllMemories(opts.storeLimit);
  const dirs = contextMemoryReadDirs();

  const resolvable: ReachabilityAudit["resolvable"] = [];
  const unreachable: ReachabilityAudit["unreachable"] = [];
  let scanned = 0;

  for (const row of rows) {
    if (row.type === null) continue;
    scanned++;

    const derived = mirrorFileNameFor(row.type, row.key);
    let derivedExists = false;
    for (const dir of dirs) {
      if (await readFile(path.join(dir, derived), "utf8").catch(() => null)) derivedExists = true;
    }
    if (derivedExists) continue;

    const derivedName = derived.replace(/\.md$/, "");
    // Same two names, same order, as the write path's resolution — an audit
    // that used a different rule would report a reachability the reconciler
    // does not actually have.
    let found: string | null = null;
    for (const candidate of derivedName === row.key ? [derivedName] : [derivedName, row.key]) {
      const typed = await pageOfType(candidate, row.type);
      if (typed.length === 1) {
        found = typed[0];
        break;
      }
    }

    if (found) resolvable.push({ key: row.key, derived, page: path.basename(found) });
    else unreachable.push({ key: row.key, derived });
  }

  return { scanned, resolvable, unreachable };
}
