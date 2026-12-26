// Plans the store half of context's wikilink -> markdown link conversion
// (context#426, context#432, argus#1128). Pure: rows, the vault's page index and
// each row's mirror-file body in, a list of row rewrites out. The I/O lives in
// repoint-store-markdown-links.ts.
//
// The vault's files are converted by context#432 and `memories.content` is not,
// so every memory_remember update built from a recalled body would write the
// `[[wikilinks]]` straight back to disk. This rewrites the store's bodies by the
// same convention: a file-relative path with `.md` (the row's page lives in
// MEMORY/, so `fact_x.md` or `../SESSIONS/y.md`), an alias kept as the text,
// otherwise the target's title (frontmatter `name`, else its H1), otherwise the
// file stem; `#Heading` becomes `#github-style-slug`; an image embed becomes
// `![file](path)` and a note embed a plain link. Code spans and fences are never
// touched.
//
// The vault is authoritative (context#153), so a rewrite is planned only where
// the rewritten body equals the row's mirror file. A row whose file still
// differs, or that has no file, is reported for a human and left alone: either
// side could be the one that is wanted. That also fixes the order: this runs
// after the vault conversion lands, not before.
import path from "node:path";

export interface PageEntry {
  /** Vault-relative path with its extension: `MEMORY/fact_x.md`. */
  path: string;
  /** Frontmatter `name`, else the first H1; empty when the file has neither. */
  title: string;
}

export interface PageIndex {
  pages: ReadonlyMap<string, PageEntry>;
  /** Lower-cased lookup name -> vault paths, by full path and by file name, with and without `.md`. */
  byName: ReadonlyMap<string, readonly string[]>;
}

export function buildPageIndex(entries: readonly PageEntry[]): PageIndex {
  const pages = new Map<string, PageEntry>();
  const byName = new Map<string, string[]>();
  const claim = (name: string, vaultPath: string) => {
    const key = name.toLowerCase();
    const list = byName.get(key) ?? [];
    if (!list.includes(vaultPath)) list.push(vaultPath);
    byName.set(key, list);
  };
  for (const entry of entries) {
    pages.set(entry.path, entry);
    const bare = entry.path.replace(/\.md$/, "");
    for (const name of [entry.path, bare, path.posix.basename(entry.path), path.posix.basename(bare)]) {
      claim(name, entry.path);
    }
  }
  for (const list of byName.values()) list.sort();
  return { pages, byName };
}

// `[[target#anchor|alias]]`, optionally an embed (`!`). Obsidian puts the anchor before the alias.
const WIKILINK = /(!?)\[\[([^\][|\n]+?)(?:\|([^\][\n]*))?\]\]/g;
const FENCE = /^(```|~~~)/;
const INLINE_CODE = /`[^`\n]*`/g;

// The title an unaliased link takes, by the converter's rule (convert_wikilinks.py
// `frontmatter_name` then `first_h1`): the frontmatter `name`, quotes stripped as
// written; else the first H1 outside frontmatter and fenced code. Empty when the
// page has neither, so the caller falls back to the file stem.
const FENCE_LINE = /^\s*(```|~~~)/;
const H1_LINE = /^#\s+(.+?)\s*#*\s*$/;

export function converterPageTitle(text: string): string {
  return frontmatterName(text) || firstH1(text);
}

function frontmatterName(text: string): string {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return "";
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") return "";
    const colon = line.indexOf(":");
    if (colon !== -1 && line.slice(0, colon).trim() === "name") {
      return line.slice(colon + 1).trim().replace(/^["']+|["']+$/g, "");
    }
  }
  return "";
}

function firstH1(text: string): string {
  let inFence = false;
  let inFrontmatter = false;
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (index === 0 && line.trim() === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      inFrontmatter = line.trim() !== "---";
      continue;
    }
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    const match = inFence ? null : H1_LINE.exec(line);
    if (match) return match[1] ?? "";
  }
  return "";
}

export function githubSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

// Character ranges inside fenced code blocks or inline code spans.
function protectedSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  let pos = 0;
  let fenceStart: number | null = null;
  for (const line of text.split(/(?<=\n)/)) {
    if (FENCE.test(line)) {
      if (fenceStart === null) fenceStart = pos;
      else {
        spans.push([fenceStart, pos + line.length]);
        fenceStart = null;
      }
    }
    pos += line.length;
  }
  if (fenceStart !== null) spans.push([fenceStart, text.length]);
  for (const match of text.matchAll(INLINE_CODE)) spans.push([match.index, match.index + match[0].length]);
  return spans;
}

const inside = (spans: readonly [number, number][], offset: number): boolean =>
  spans.some(([start, end]) => start <= offset && offset < end);

/** The `[[wikilinks]]` outside code in a body. */
export function countWikilinks(text: string): number {
  const spans = protectedSpans(text);
  let count = 0;
  for (const match of text.matchAll(WIKILINK)) if (!inside(spans, match.index)) count++;
  return count;
}

const escapeText = (text: string): string => text.replace(/([[\]])/g, "\\$1");
// Spaces only, as the converter writes it: parentheses in a target stay literal.
const encodeHref = (href: string): string => href.replace(/ /g, "%20");

// One match is the page. Several: the one live page wins over ARCHIVE/ twins
// (the rule issue #185 asks for). Anything else is ambiguous.
function pickLiveMatch(found: readonly string[]): string | undefined {
  if (found.length === 1) return found[0];
  const live = found.filter((vaultPath) => !vaultPath.startsWith("ARCHIVE/"));
  return live.length === 1 ? live[0] : undefined;
}

export type Change = [from: string, to: string];
export type Unresolved = [target: string, candidates: string[]];

export function repointToMarkdown(
  text: string,
  /** Vault folder of the page the text lives in; links are written relative to it. */
  pageDir: string,
  index: PageIndex
): { text: string; changes: Change[]; unresolved: Unresolved[] } {
  const spans = protectedSpans(text);
  const changes: Change[] = [];
  const unresolved: Unresolved[] = [];
  const rewritten = text.replace(
    WIKILINK,
    (whole: string, bang: string, inner: string, alias: string | undefined, offset: number) => {
      if (inside(spans, offset)) return whole;
      const hash = inner.indexOf("#");
      const target = (hash === -1 ? inner : inner.slice(0, hash)).trim();
      const heading = hash === -1 ? "" : inner.slice(hash + 1).trim();
      const lookup = target.toLowerCase();
      const found = index.byName.get(lookup) ?? index.byName.get(lookup.replace(/\.md$/, "")) ?? [];
      const match = pickLiveMatch(found);
      if (match === undefined || heading.startsWith("^")) {
        unresolved.push([target, [...found]]);
        return whole;
      }
      const page = index.pages.get(match) as PageEntry;
      const isNote = page.path.endsWith(".md");
      const href = `${encodeHref(path.posix.relative(pageDir, page.path))}${heading && isNote ? `#${githubSlug(heading)}` : ""}`;
      const stem = path.posix.basename(page.path, ".md");
      const rendered =
        bang && !isNote
          ? `![${escapeText(path.posix.basename(page.path))}](${href})`
          : `[${escapeText(alias?.trim() || page.title.trim() || stem)}](${href})`;
      changes.push([whole, rendered]);
      return rendered;
    }
  );
  return { text: rewritten, changes, unresolved };
}

export interface RepointRow {
  id: string;
  key: string;
  type: string | null;
  content: string;
  content_hash: string | null;
  updated_at: string;
}

export interface RowRewrite {
  id: string;
  key: string;
  // The row's updated_at when it was read: the write is conditional on it, so
  // a row changed since the read is skipped rather than overwritten.
  updatedAt: string;
  before: string;
  after: string;
  // ADR-006 hash of `after`, written with it so the mirror's divergence check
  // (argus#379) still recognises the file as in step with the store.
  contentHash: string;
  changes: Change[];
}

export interface HeldRow {
  key: string;
  before: string;
  after: string;
  changes: Change[];
}

export interface MarkdownRepointPlan {
  updates: RowRewrite[];
  // Rewritten body still differs from the mirror file: a human decides which
  // side is wanted before either is overwritten.
  diverged: HeldRow[];
  // No mirror file to verify the rewrite against.
  noFile: HeldRow[];
  unresolved: { target: string; candidates: string[]; keys: string[] }[];
  // Typed rows with nothing to rewrite.
  unchanged: number;
  // Untyped rows (sessions, legacy keys): out of scope, never planned.
  untyped: number;
  // How many untyped rows still hold a wikilink after a full run.
  untypedWithWikilinks: number;
  // The "before" half of the acceptance count: rows and links holding `[[` now.
  wikilinkRowsBefore: number;
  wikilinksBefore: number;
}

export async function planStoreMarkdownRepoint(
  rows: readonly RepointRow[],
  index: PageIndex,
  // Mirror-file body (below the frontmatter) per row key; absent when the row has no file.
  fileBodies: ReadonlyMap<string, string>,
  hashBody: (body: string) => Promise<string>,
  pageDir = "MEMORY"
): Promise<MarkdownRepointPlan> {
  const plan: MarkdownRepointPlan = {
    updates: [],
    diverged: [],
    noFile: [],
    unresolved: [],
    unchanged: 0,
    untyped: 0,
    untypedWithWikilinks: 0,
    wikilinkRowsBefore: 0,
    wikilinksBefore: 0,
  };
  const unresolved = new Map<string, { candidates: string[]; keys: string[] }>();

  for (const row of rows) {
    const links = countWikilinks(row.content);
    if (links > 0) {
      plan.wikilinkRowsBefore++;
      plan.wikilinksBefore += links;
    }
    if (row.type === null) {
      plan.untyped++;
      if (links > 0) plan.untypedWithWikilinks++;
      continue;
    }
    const { text: after, changes, unresolved: missing } = repointToMarkdown(row.content, pageDir, index);
    for (const [target, found] of missing) {
      const entry = unresolved.get(target) ?? { candidates: found, keys: [] };
      if (!entry.keys.includes(row.key)) entry.keys.push(row.key);
      unresolved.set(target, entry);
    }
    if (changes.length === 0) {
      plan.unchanged++;
      continue;
    }
    const held: HeldRow = { key: row.key, before: row.content, after, changes };
    const contentHash = await hashBody(after);
    const update: RowRewrite = { id: row.id, key: row.key, updatedAt: row.updated_at, before: row.content, after, contentHash, changes };
    const fileBody = fileBodies.get(row.key);
    if (fileBody === undefined) {
      // No mirror file to verify against: the owner's rule (memory-mcp#185) rewrites a row
      // whose every link resolves to one live page, and holds the whole row otherwise.
      if (missing.length === 0) plan.updates.push(update);
      else plan.noFile.push(held);
      continue;
    }
    if ((await hashBody(fileBody)) !== contentHash) {
      plan.diverged.push(held);
      continue;
    }
    plan.updates.push(update);
  }

  plan.unresolved = [...unresolved]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([target, entry]) => ({ target, ...entry }));
  return plan;
}
