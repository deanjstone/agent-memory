// Link references in a memory body (memory-mcp#120, Cairn rename phase 5). Markdown links are the
// accepted form and the reconciler reads them to hold a page whose link names nothing; the old
// wikilink form is still detected so the reconciler can reject it. Code fences and inline code are
// not links. The resolver is passed in: the store, the vault's file list and the vault's frontmatter
// names each know a different part of what a link may name.

export interface LinkRef {
  /** 1-based line in the body the link sits on. */
  line: number;
  /** The link as written, brackets included. */
  raw: string;
  /** The name the link resolves by: no alias, no heading anchor. */
  target: string;
}

// Same shape as the vault lint's old wikilink pattern: an embed is a link too.
const WIKILINK = /!?\[\[([^[\]\n]+?)\]\]/g;
const FENCE = /^\s*(```|~~~)/;
const INLINE_CODE = /`[^`\n]*`/g;

/** The old wikilink form, which the vault no longer accepts (Cairn rename phase 5). */
export function wikilinkRefs(content: string): LinkRef[] {
  const refs: LinkRef[] = [];
  let inFence = false;
  content.split("\n").forEach((text, index) => {
    if (FENCE.test(text)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const visible = text.replace(INLINE_CODE, "");
    for (const match of visible.matchAll(WIKILINK)) {
      const target = match[1].split("|")[0].split("#")[0].trim();
      if (target) refs.push({ line: index + 1, raw: match[0], target });
    }
  });
  return refs;
}

// A markdown link to a memory file, `[label](name.md)` or `[label](path/name.md#heading)`. The vault
// lint refuses a `.md` target that names no file (memory-mcp#153), so the reconciler checks these
// before staging. A URL, an in-page anchor or a non-`.md` target is not a file link.
const MARKDOWN_LINK = /(?<!!)\[[^\]\n]*\]\(\s*([^)\s]+)\s*\)/g;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Decodes a percent-encoded link target; a malformed encoding keeps the raw text. */
export function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The decoded `.md` path (without `#anchor`) from a raw markdown link `[label](href)`.
 * Null for URLs, anchors, non-`.md` targets, or strings that do not match a markdown link.
 */
export function markdownLinkHref(raw: string): string | null {
  const match = /(?<!!)\[[^\]\n]*\]\(\s*([^)\s]+)\s*\)/.exec(raw);
  if (!match) return null;
  const href = match[1];
  if (URL_SCHEME.test(href) || href.startsWith("#")) return null;
  const file = href.split("#")[0];
  if (!file.endsWith(".md")) return null;
  return safeDecode(file);
}

export function markdownFileRefs(content: string): LinkRef[] {
  const refs: LinkRef[] = [];
  let inFence = false;
  content.split("\n").forEach((text, index) => {
    if (FENCE.test(text)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const visible = text.replace(INLINE_CODE, "");
    for (const match of visible.matchAll(MARKDOWN_LINK)) {
      const href = match[1];
      if (URL_SCHEME.test(href) || href.startsWith("#")) continue;
      const file = href.split("#")[0];
      if (!file.endsWith(".md")) continue;
      const stem = safeDecode(file.slice(file.lastIndexOf("/") + 1, -".md".length));
      if (stem) refs.push({ line: index + 1, raw: match[0], target: stem });
    }
  });
  return refs;
}
