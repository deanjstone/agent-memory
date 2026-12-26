// The one reader for a vault file's frontmatter (argus#569). Splitting the
// block from the body, and reading keys out of it, used to be done by six
// hand-rolled parsers that disagreed on `\r\n`, on which `applies_to` shapes
// exist, and on where the block ends. The write side is composeFrontmatter in
// contextMirror.ts (argus#465); this is its read side.
//
// Deliberately not a YAML parser (minimal dependencies). The vault's
// frontmatter is flat `key: value` lines, block lists under a key, and one
// legacy nested `metadata:` block, and that is all this reads.
//
// This file must import nothing. scripts/ compiles under its own rootDir and
// deploy.sh installs `dist/scripts/*.js` flat, so tsconfig.shared.json
// compiles this same source a second time into dist/scripts/frontmatter.js for
// sync-files-to-supabase to import as a sibling. Any import here would be
// missing beside it at runtime.

export interface FrontmatterEntry {
  readonly key: string;
  /** The key line plus every indented or list line under it, verbatim, `\n`-joined. */
  readonly text: string;
}

export interface Frontmatter {
  /** Every top-level key in file order. Empty when the file has no frontmatter block. */
  readonly entries: readonly FrontmatterEntry[];
  /**
   * Everything below the closing fence, untrimmed. The whole file when it has
   * no frontmatter block: a hand-created page is all body, not malformed.
   */
  readonly body: string;
  /**
   * A key's single-line value as written — trimmed, but quotes kept, because
   * the mirror writes it back. Null when absent or empty. Falls back to the
   * legacy nested `metadata:` block (pre-context#161) when there is no
   * top-level key; a top-level key wins, so a half-migrated file reads as its
   * new value.
   */
  scalar(key: string): string | null;
  /**
   * A list-valued key, with quotes stripped from each item. Three shapes: a
   * block list (`key:` then `  - a` lines, what the mirror writes), a
   * single-line scalar (`key: a`, most of the hand-written corpus), and an
   * inline flow list (`key: [a, b]`). Empty when absent or empty.
   */
  list(key: string): string[];
}

const FENCE = "---\n";
const KEY_LINE = /^([A-Za-z0-9_-]+):/;
const LEGACY_PARENT = "metadata";

/**
 * Read `contents` (CRLF or LF — they read identically).
 *
 * The block opens with a first line of exactly `---` and closes at the first
 * later line of exactly `---` that ends in a newline. Anything else, including
 * a closing fence on the last line with no newline, means no block. For an LF
 * file this is byte-for-byte the split the ADR-006 content hash has always
 * used; changing it would make the reconciler read untouched files as edits.
 */
export function readFrontmatter(contents: string): Frontmatter {
  const text = contents.replace(/\r\n/g, "\n");
  if (!text.startsWith(FENCE)) return frontmatter([], text);
  // From 3, not 4: an empty block's closing fence starts at the opening one's newline.
  const end = text.indexOf(`\n${FENCE}`, FENCE.length - 1);
  if (end === -1) return frontmatter([], text);
  return frontmatter(entriesOf(text.slice(FENCE.length, end + 1)), text.slice(end + 1 + FENCE.length));
}

function entriesOf(block: string): FrontmatterEntry[] {
  const entries: { key: string; lines: string[] }[] = [];
  for (const line of block.split("\n")) {
    if (line.length === 0) continue;
    const key = KEY_LINE.exec(line);
    if (key) entries.push({ key: key[1], lines: [line] });
    // Indented continuation, or a list item, belonging to the key above it.
    else entries.at(-1)?.lines.push(line);
  }
  return entries.map((e) => ({ key: e.key, text: e.lines.join("\n") }));
}

function frontmatter(entries: FrontmatterEntry[], body: string): Frontmatter {
  const entry = (key: string) => entries.find((e) => e.key === key);
  const inline = (e: FrontmatterEntry) => e.text.split("\n")[0].slice(e.key.length + 1).trim();

  function nested(key: string): string | null {
    const parent = entry(LEGACY_PARENT);
    if (!parent) return null;
    for (const line of parent.text.split("\n").slice(1)) {
      const match = /^\s+([A-Za-z0-9_-]+):(.*)$/.exec(line);
      if (match?.[1] === key) return match[2].trim() || null;
    }
    return null;
  }

  return {
    entries,
    body,
    scalar(key) {
      const found = entry(key);
      return found ? inline(found) || null : nested(key);
    },
    list(key) {
      const found = entry(key);
      if (!found) return [];
      const value = inline(found);
      if (value.startsWith("[") && value.endsWith("]")) {
        return value.slice(1, -1).split(",").map(unquote).filter(Boolean);
      }
      if (value.length > 0) return [unquote(value)];
      return found.text
        .split("\n")
        .slice(1)
        .map((line) => /^\s*-\s+(.+?)\s*$/.exec(line)?.[1])
        .filter((item): item is string => item !== undefined)
        .map(unquote);
    },
  };
}

// The write side of a single-line scalar (argus#819). The mirror emits free
// text — `description` — and strict YAML (PyYAML safe_load, which the context
// repo's lint runs) rejects a plain scalar holding `: ` or opening with `*`,
// `&` or a quote. Only those are quoted: always quoting would rewrite every
// plain description already in the vault.
const PLAIN_LEADING_INDICATOR = /^[,[\]{}#&*!|>'"%@`]/;
const PLAIN_LEADING_BLOCK_INDICATOR = /^[-?:](\s|$)/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
// Plain text YAML resolves to a non-string: null, booleans, numbers, dates.
const PLAIN_NON_STRING =
  /^(?:~|null|true|false|yes|no|on|off|[-+]?(?:\d[\d_,.:/-]*|\.\d+|\.inf|\.nan)(?:e[-+]?\d+)?)$/i;

function needsQuoting(text: string): boolean {
  return (
    text.length === 0 ||
    text !== text.trim() ||
    CONTROL_CHARACTER.test(text) ||
    PLAIN_LEADING_INDICATOR.test(text) ||
    PLAIN_LEADING_BLOCK_INDICATOR.test(text) ||
    text.includes(": ") ||
    text.includes(" #") ||
    text.endsWith(":") ||
    PLAIN_NON_STRING.test(text)
  );
}

/**
 * `text` as a single-line YAML scalar: as it is when plain is valid, else a
 * double-quoted scalar. JSON.stringify output is valid YAML double-quoted, with
 * `\` and `"` escaped.
 */
export function quoteYamlScalarIfNeeded(text: string): string {
  return needsQuoting(text) ? JSON.stringify(text) : text;
}

/**
 * The text a raw scalar (as scalar() returns it, quotes kept) stands for. A
 * plain scalar is returned as it is. A malformed or YAML-only-escaped quoted
 * one falls back to its inner text rather than failing.
 */
export function unquoteYamlScalar(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return parsed;
    } catch {
      // A YAML escape JSON lacks (`\e`, `\x41`): keep the inner text as written.
    }
    return raw.slice(1, -1);
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}

function unquote(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}
