// One-off store migration: rewrite `[[wikilinks]]` in typed rows' content to the
// markdown links the vault moves to (context#426, argus#1128). Rules and the
// verification against each row's mirror file: repointStoreMarkdownLinksPlan.ts.
//
// Run it only after the vault conversion (context#432) has landed and the
// vault's files carry markdown links. A row with a mirror file is written only
// where its rewritten body equals that file. A row with no mirror file is written
// when every one of its links resolves to one live page (the owner's rule,
// memory-mcp#185); a row with an unresolved link is held whole and reported.
//
// Store: the Worker (D1) only. The script selects its backend the same way the
// stdio server does (scripts/memoryStore.ts mirrors src/services/backendSelection.ts)
// and refuses to run on the Supabase fallback, which is no longer the live store.
//
//   pnpm run build:scripts
//   MEMORY_WORKER_URL=… MEMORY_WORKER_TOKEN=… \
//     node dist/scripts/repoint-store-markdown-links.js --dry-run [--no-page-report <file>]   # read-only (the default)
//     node dist/scripts/repoint-store-markdown-links.js --apply --journal <file> [--no-page-report <file>]   # write
//
// The dry run never calls the write operation. The dry run prints counts and
// unresolved targets, never a body or a row's text. The vault is read from
// CAIRN_VAULT_PATH (default ~/cairn), read-only.
//
// Before --apply writes anything it writes the journal: each row's body,
// content_hash and updated_at as read. After each successful write it appends
// the updated_at the write left to <journal>.applied.jsonl. restore-repointed-rows.ts
// rolls the rows back from those two files.
//
// What a write changes, and why:
//   - `content`, rewritten, and `content_hash`, the ADR-006 hash of the new body,
//     so the mirror's divergence check (argus#379) still sees the file as in step.
//   - `updated_at` is set by the Worker to now. Type, tags, topics and lifecycle
//     are not touched.
// Each write is conditional on the row's updated_at as read, so a row edited
// between the read and the write is skipped and reported, not overwritten.
import { existsSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, relative } from "node:path";
// Siblings at runtime, not ../src/utils/*.js: see sync-files-to-supabase.ts.
import { hashMemoryBody } from "./contentHash.js";
import { loadEnvFile } from "./envFile.js";
import { readFrontmatter } from "./frontmatter.js";
import { createMemoryStore } from "./memoryStore.js";
import { memoryReadDirs, vaultPath } from "./vaultPaths.js";
import {
  buildPageIndex,
  converterPageTitle,
  planStoreMarkdownRepoint,
  type PageEntry,
  type RepointRow,
} from "./repointStoreMarkdownLinksPlan.js";

loadEnvFile(new URL("../.env", import.meta.url));

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const dryRun = args.includes("--dry-run");
if (apply && dryRun) {
  console.error("--apply and --dry-run are exclusive");
  process.exit(2);
}
const flagValue = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const journalPath = flagValue("--journal");
const noPageReportPath = flagValue("--no-page-report");
if (apply && !journalPath) {
  console.error("--apply needs --journal <file>: the rollback record is written before the first write");
  process.exit(2);
}
if (apply && existsSync(journalPath as string)) {
  console.error(`journal ${journalPath} already exists; choose a new file so a rollback record is never overwritten`);
  process.exit(2);
}

const store = createMemoryStore(process.env);
if (store === null || store.backend !== "worker") {
  console.error("refusing to run: the Worker store is required; set MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN (Supabase is not the live store)");
  process.exit(2);
}

const vault = vaultPath();
const memoryDirs = memoryReadDirs(vault);

// Every file in the vault, the way a link can name it: notes with their title,
// anything else (an attachment) by path alone.
const SKIPPED_DIRS = new Set([".git", ".obsidian", "node_modules"]);
const entries: PageEntry[] = [];
const walk = (dir: string): void => {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isDirectory()) {
      if (!SKIPPED_DIRS.has(item.name)) walk(join(dir, item.name));
    } else if (item.isFile()) {
      const full = join(dir, item.name);
      const vaultRelative = relative(vault, full).split("\\").join("/");
      entries.push({ path: vaultRelative, title: item.name.endsWith(".md") ? converterPageTitle(readFileSync(full, "utf8")) : "" });
    }
  }
};
walk(vault);
if (!entries.some((entry) => entry.path.startsWith("MEMORY/"))) {
  console.error(`no pages under ${memoryDirs.join(" or ")} — set CAIRN_VAULT_PATH to the vault root`);
  process.exit(2);
}
const index = buildPageIndex(entries);

// A row's mirror file is the page named for its key, in the memory directory.
const fileBodies = new Map<string, string>();
for (const dir of memoryDirs) {
  for (const item of readdirSync(dir)) {
    if (item.endsWith(".md")) fileBodies.set(item.slice(0, -3), readFrontmatter(readFileSync(join(dir, item), "utf8")).body);
  }
}

// getAllMemories defaults to 1000 rows on the Worker; the store holds more.
const memories = await store.getAllMemories(10_000);
const rows: RepointRow[] = memories.map((memory) => ({
  id: memory.id,
  key: memory.key,
  type: memory.type,
  content: memory.content,
  content_hash: memory.content_hash ?? null,
  updated_at: memory.updated_at,
}));
const plan = await planStoreMarkdownRepoint(rows, index, fileBodies, hashMemoryBody);

const links = (held: { changes: unknown[] }[]) => held.reduce((n, h) => n + h.changes.length, 0);
const updatesWithMirror = plan.updates.filter((u) => fileBodies.has(u.key));
const updatesWithoutMirror = plan.updates.filter((u) => !fileBodies.has(u.key));
const linkCount = (rewrites: { changes: unknown[] }[]) => rewrites.reduce((n, r) => n + r.changes.length, 0);
console.log(
  `rows ${rows.length} (${rows.length - plan.untyped} typed, ${plan.untyped} untyped and out of scope)\n` +
    `before: ${plan.wikilinksBefore} wikilink(s) in ${plan.wikilinkRowsBefore} row(s) ` +
    `(${plan.untypedWithWikilinks} untyped row(s) among them, never rewritten)\n` +
    `would change: ${plan.updates.length + plan.diverged.length + plan.noFile.length} row(s), ` +
    `${linkCount(plan.updates) + links(plan.diverged) + links(plan.noFile)} link(s)\n` +
    `  verified against the mirror file (written by --apply): ${updatesWithMirror.length} row(s), ${linkCount(updatesWithMirror)} link(s)\n` +
    `  no mirror file, every link resolves (written by --apply, owner rule): ${updatesWithoutMirror.length} row(s), ${linkCount(updatesWithoutMirror)} link(s)\n` +
    `  still differ from the mirror file (need a human): ${plan.diverged.length} row(s), ${links(plan.diverged)} link(s)\n` +
    `  no mirror file, an unresolved link (held whole): ${plan.noFile.length} row(s), ${links(plan.noFile)} link(s)\n` +
    `unchanged typed rows: ${plan.unchanged}\n` +
    `unresolved targets (left as they are): ${plan.unresolved.length}`
);
for (const u of plan.unresolved) {
  const reason = u.candidates.length ? `ambiguous: ${u.candidates.join(", ")}` : "no matching page";
  console.log(`  [[${u.target}]] — ${reason} — in ${u.keys.join(", ")}`);
}

if (noPageReportPath) {
  const lines = plan.noFile.map((held) => `${held.key}\t${held.changes.length} link(s)`);
  writeFileSync(noPageReportPath, `${lines.join("\n")}\n`, { flag: "wx" });
  console.log(`no-page rows listed in ${noPageReportPath} (${lines.length})`);
}

if (!apply) {
  console.log("\ndry run (read-only) — pass --apply --journal <file> to write the verified rewrites");
  process.exit(0);
}

// Write-ahead: the rollback record holds every row's body before the first write.
const hashById = new Map(rows.map((row) => [row.id, row.content_hash]));
const journal = plan.updates.map((u) => ({
  id: u.id,
  key: u.key,
  content: u.before,
  contentHash: hashById.get(u.id) ?? null,
  updatedAt: u.updatedAt,
}));
writeFileSync(journalPath as string, `${JSON.stringify(journal)}\n`, { flag: "wx" });
const appliedPath = `${journalPath}.applied.jsonl`;
writeFileSync(appliedPath, "", { flag: "wx" });

let written = 0;
const skipped: string[] = [];
const failed: string[] = [];
for (const u of plan.updates) {
  try {
    const result = await store.repointMemoryContentIfUnchanged(u.key, u.updatedAt, u.after);
    if (result === null) {
      skipped.push(u.key);
      continue;
    }
    appendFileSync(appliedPath, `${JSON.stringify({ key: u.key, updatedAtAfter: result.updated_at })}\n`);
    written++;
  } catch (error) {
    failed.push(`${u.key}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(`\napplied: ${written} row(s) written; rollback record ${journalPath}`);
console.log(`after (rows verified, written): ${written} of ${plan.updates.length}; re-run the dry run for the count left`);
if (skipped.length) console.log(`skipped, changed since read: ${skipped.join(", ")}`);
for (const f of failed) console.error(`failed: ${f}`);
process.exit(failed.length ? 1 : 0);
