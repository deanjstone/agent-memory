// memory-mcp#119: pure link composition, source parsing, search-based related
// memory resolution, 5 KB cap budgeting, and pending URL/session upgrades.
// Runtime-free (no node:fs / node:child_process) so both stdio and CF Worker share it.
import { z } from "zod";
import type { Memory, SearchResult } from "../types.js";
import {
  MAX_AUTO_RELATED_MEMORIES,
  MAX_KEY_LENGTH,
  MAX_RELATED_MEMORIES,
  MAX_SESSION_ID_LENGTH,
  MAX_SOURCE_ISSUE_LENGTH,
  MEMORY_LINKS_HEADING,
  RELATED_MEMORY_MIN_SIMILARITY,
  SESSION_TAG,
} from "../constants.js";
import { memoryNameResolver, titleOf } from "./memoryGraph.js";
import { isMemoryOutOfDate } from "./memoryStaleness.js";
import { mirrorFileNameFor } from "./mirrorFileName.js";

export interface ParsedIssueRef {
  owner: string;
  repo: string;
  kind: "issues" | "pull";
  number: number;
  url: string;
  label: string;
}

export type SessionLink =
  | { kind: "page"; label: string; path: string }
  | { kind: "unmirrored"; sessionId: string }
  | { kind: "unknown" };

export type IssueLink =
  | { kind: "page"; label: string; path: string }
  | { kind: "url"; ref: ParsedIssueRef }
  | { kind: "unknown" };

export interface ParsedLinksSection {
  relatedLine: string | null;
  session: SessionLink;
  issue: IssueLink;
}

export interface RelatedMemoryLink {
  key: string;
  title: string;
  fileName: string;
  markdown: string;
}

export interface SourcePageResolver {
  resolveSessionPage(sessionId: string): Promise<string | null>;
  resolveIssuePage(ref: ParsedIssueRef): Promise<string | null>;
}

const GITHUB_ISSUE_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/([1-9]\d*)(?:\/)?(?:[?#].*)?$/i;
const GITHUB_ISSUE_SHORTHAND = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;

export function parseSourceIssue(raw: string): ParsedIssueRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = GITHUB_ISSUE_URL.exec(trimmed);
  if (urlMatch) {
    const [, owner, repo, rawKind, numStr] = urlMatch;
    const kind = rawKind.toLowerCase() === "pull" ? "pull" : "issues";
    const number = Number(numStr);
    return {
      owner,
      repo,
      kind,
      number,
      url: `https://github.com/${owner}/${repo}/${kind}/${number}`,
      label: `${owner}/${repo}#${number}`,
    };
  }
  const shortMatch = GITHUB_ISSUE_SHORTHAND.exec(trimmed);
  if (shortMatch) {
    const [, owner, repo, numStr] = shortMatch;
    const number = Number(numStr);
    return {
      owner,
      repo,
      kind: "issues",
      number,
      url: `https://github.com/${owner}/${repo}/issues/${number}`,
      label: `${owner}/${repo}#${number}`,
    };
  }
  return null;
}

export const sourceIssueSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SOURCE_ISSUE_LENGTH)
  .refine((value) => parseSourceIssue(value) !== null, {
    message: 'Expected a GitHub issue/PR URL ("https://github.com/owner/repo/issues/123") or shorthand ("owner/repo#123")',
  });

export const sessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SESSION_ID_LENGTH)
  .refine((value) => !/[\r\n\u0000-\u001f\u007f]/.test(value), {
    message: "Session id must be a single line with no control characters",
  });

export const relatedMemoriesSchema = z
  .array(z.string().trim().min(1).max(MAX_KEY_LENGTH))
  .min(1)
  .max(MAX_RELATED_MEMORIES);

function escapeLinkText(text: string): string {
  return text.replace(/[\[\]]/g, "\\$&").replace(/\r?\n/g, " ").trim();
}

const RELATED_LABEL_MAX_LENGTH = 80;

// Related-link labels are derived from the target's first non-empty line, unwrapped
// of inline markdown links BEFORE slicing to 80 chars so a long line never cuts mid-URL
// into `[...](truncated`. Both cairn's reachability_lint.py and wikilinks.ts match links
// with `\[[^\]]*\]\(` (which stops at `\]` too), and an odd backtick from an 80-char slice
// swallows sibling links on the same `- Related:` line. Replace brackets and drop backticks
// so every generated related link parses cleanly everywhere (memory-mcp#218).
function sanitizeRelatedLabel(text: string): string {
  return text
    .replace(/`/g, "")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}

function relatedLabelOf(target: Memory): string {
  const firstLine = target.content
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  const unwrapped = firstLine ? firstLine.replace(/!?\[([^\]]*)\]\([^)\s]+\)/g, "$1").trim() : "";
  const sliced = unwrapped ? unwrapped.slice(0, RELATED_LABEL_MAX_LENGTH).trimEnd() : "";
  const cleaned = sanitizeRelatedLabel(sliced);
  return cleaned || sanitizeRelatedLabel(target.key);
}

function stemOfPath(filePath: string): string {
  const base = filePath.split("/").pop() ?? filePath;
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

export function formatSessionLine(session: SessionLink): string {
  if (session.kind === "page") return `- Session: [${escapeLinkText(session.label)}](${session.path})`;
  if (session.kind === "unmirrored") return `- Session: \`${session.sessionId}\` (unmirrored)`;
  return "- Session: unknown";
}

export function formatIssueLine(issue: IssueLink): string {
  if (issue.kind === "page") return `- Issue/PR: [${escapeLinkText(issue.label)}](${issue.path})`;
  if (issue.kind === "url") return `- Issue/PR: [${escapeLinkText(issue.ref.label)}](${issue.ref.url})`;
  return "- Issue/PR: unknown";
}

const SESSION_PAGE_LINE = /^- Session:\s+\[([^\]]+)\]\((\.\.\/SESSIONS\/[^)\s]+\.md)\)$/;
const SESSION_UNMIRRORED_LINE = /^- Session:\s+`([^`\n]+)`\s+\(unmirrored\)$/;
const SESSION_UNKNOWN_LINE = /^- Session:\s+unknown$/;

const ISSUE_PAGE_LINE = /^- Issue\/PR:\s+\[([^\]]+)\]\((\.\.\/ISSUES\/[^)\s]+\.md)\)$/;
const ISSUE_URL_LINE = /^- Issue\/PR:\s+\[([^\]]+)\]\((https:\/\/github\.com\/[^)\s]+)\)$/;
const ISSUE_UNKNOWN_LINE = /^- Issue\/PR:\s+unknown$/;

const RELATED_LINE = /^- Related:\s+(.+)$/;

function parseSessionLine(line: string): SessionLink | null {
  const page = SESSION_PAGE_LINE.exec(line);
  if (page) return { kind: "page", label: page[1].replace(/\\([\[\]])/g, "$1"), path: page[2] };
  const unmirrored = SESSION_UNMIRRORED_LINE.exec(line);
  if (unmirrored) return { kind: "unmirrored", sessionId: unmirrored[1] };
  if (SESSION_UNKNOWN_LINE.test(line)) return { kind: "unknown" };
  return null;
}

function parseIssueLine(line: string): IssueLink | null {
  const page = ISSUE_PAGE_LINE.exec(line);
  if (page) return { kind: "page", label: page[1].replace(/\\([\[\]])/g, "$1"), path: page[2] };
  const url = ISSUE_URL_LINE.exec(line);
  if (url) {
    const ref = parseSourceIssue(url[2]);
    if (ref) return { kind: "url", ref };
  }
  if (ISSUE_UNKNOWN_LINE.test(line)) return { kind: "unknown" };
  return null;
}

/**
 * Splits a trailing managed `## Links` section from `content`. Only a trailing
 * section composed solely of our managed bullets (`- Related:`, `- Session:`,
 * `- Issue/PR:`) is recognised, so user prose containing `## Links` is untouched.
 */
export function splitLinksSection(content: string): { body: string; links: ParsedLinksSection | null } {
  const normalized = content.replace(/\r\n/g, "\n").trimEnd();
  const marker = `\n${MEMORY_LINKS_HEADING}\n`;
  let headingIdx = normalized.lastIndexOf(marker);
  let blockStart = headingIdx === -1 ? -1 : headingIdx + 1;
  if (headingIdx === -1 && normalized.startsWith(`${MEMORY_LINKS_HEADING}\n`)) {
    headingIdx = 0;
    blockStart = 0;
  }
  if (blockStart === -1) return { body: content, links: null };

  const afterHeading = normalized.slice(blockStart + MEMORY_LINKS_HEADING.length + 1);
  const bulletLines = afterHeading
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (bulletLines.length === 0) return { body: content, links: null };

  let relatedLine: string | null = null;
  let session: SessionLink | null = null;
  let issue: IssueLink | null = null;

  // A managed block may lack a line the writer later found unknown or never
  // recorded (memory-mcp#154). Missing session or issue lines read as unknown,
  // so a partial block still keeps the provenance it does carry.
  for (const line of bulletLines) {
    const rel = RELATED_LINE.exec(line);
    if (rel) {
      relatedLine = rel[1];
      continue;
    }
    const parsedSession = parseSessionLine(line);
    if (parsedSession) {
      session = parsedSession;
      continue;
    }
    const parsedIssue = parseIssueLine(line);
    if (parsedIssue) {
      issue = parsedIssue;
      continue;
    }
    // Any non-managed line means this is user prose, not our managed section.
    return { body: content, links: null };
  }

  const body = normalized.slice(0, blockStart).trimEnd();
  return {
    body,
    links: { relatedLine, session: session ?? { kind: "unknown" }, issue: issue ?? { kind: "unknown" } },
  };
}

export function linkFileName(target: { key: string; type: string | null }): string {
  return target.type ? mirrorFileNameFor(target.type, target.key) : `${target.key}.md`;
}

function toRelatedLink(target: Memory): RelatedMemoryLink {
  const title = titleOf(target);
  const fileName = linkFileName(target);
  const label = relatedLabelOf(target);
  return {
    key: target.key,
    title,
    fileName,
    markdown: `[${label}](${fileName})`,
  };
}

/**
 * Resolves explicit `related` targets and search-index suggestions against
 * `allMemories`, returning only links that resolve. When writing a typed
 * (mirrored) memory, only typed targets are linked so every link resolves to a
 * real file in `MEMORY/`. A target sharing the written page's file name is a
 * self-link and is skipped. `hasPage`, where the caller can see the vault, drops
 * targets whose page is not there (memory-mcp#183).
 */
export function resolveRelatedMemories(opts: {
  key: string;
  isTyped: boolean;
  explicit?: readonly string[];
  allMemories: readonly Memory[];
  searchHits: readonly SearchResult[];
  selfType?: string | null;
  hasPage?: (target: Memory) => boolean;
}): { resolved: RelatedMemoryLink[]; unresolved: string[] } {
  const normalizedSelf = opts.key.toLowerCase();
  const resolve = memoryNameResolver(opts.allMemories);
  const byKey = new Map(opts.allMemories.map((memory) => [memory.key, memory]));

  const resolved: RelatedMemoryLink[] = [];
  const unresolved: string[] = [];
  const seen = new Set<string>([normalizedSelf]);
  const selfFileName = linkFileName({ key: normalizedSelf, type: opts.selfType ?? null });
  const hasPage = opts.hasPage ?? (() => true);

  for (const raw of opts.explicit ?? []) {
    const targetKey = resolve(raw);
    if (targetKey === normalizedSelf) continue;
    const target = targetKey ? byKey.get(targetKey) : undefined;
    if (target && linkFileName(target) === selfFileName) continue;
    if (!target || (opts.isTyped && target.type === null) || !hasPage(target)) {
      unresolved.push(raw);
      continue;
    }
    if (seen.has(target.key)) continue;
    seen.add(target.key);
    resolved.push(toRelatedLink(target));
  }

  let autoCount = 0;
  for (const hit of opts.searchHits) {
    if (autoCount >= MAX_AUTO_RELATED_MEMORIES) break;
    if (seen.has(hit.key)) continue;
    if (hit.similarity !== undefined && hit.similarity < RELATED_MEMORY_MIN_SIMILARITY) continue;
    const target = byKey.get(hit.key);
    if (!target || linkFileName(target) === selfFileName || !hasPage(target)) continue;
    if (isMemoryOutOfDate(target)) continue;
    if (target.type === null && target.tags.includes(SESSION_TAG)) continue;
    if (opts.isTyped && target.type === null) continue;
    seen.add(target.key);
    resolved.push(toRelatedLink(target));
    autoCount += 1;
  }

  return { resolved, unresolved };
}

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function renderLinksBlock(opts: {
  related: readonly RelatedMemoryLink[];
  includeRelatedLine: boolean;
  sessionLine: string;
  issueLine: string;
}): string {
  const lines: string[] = [];
  if (opts.includeRelatedLine) {
    lines.push(
      opts.related.length > 0
        ? `- Related: ${opts.related.map((item) => item.markdown).join(", ")}`
        : "- Related: none"
    );
  }
  lines.push(opts.sessionLine, opts.issueLine);
  return `${MEMORY_LINKS_HEADING}\n\n${lines.join("\n")}`;
}

/**
 * Appends the `## Links` section to `body` while keeping links from pushing a
 * fitting memory over `maxBytes` (5 KB). Drops optional related-memory links
 * from the end first, then the `- Related: none` line if needed. When `body`
 * itself already exceeds the budget, keeps the full links section for the store
 * (the mirror's size cap handles archiving + summary trimming).
 */
export function fitLinksSection(opts: {
  body: string;
  related: readonly RelatedMemoryLink[];
  sessionLine: string;
  issueLine: string;
  maxBytes?: number;
  reservedBytes?: number;
}): { content: string; includedRelated: RelatedMemoryLink[]; trimmedRelatedCount: number } {
  const body = opts.body.trimEnd();
  const reserved = opts.reservedBytes ?? 0;
  const maxBytes = opts.maxBytes;

  const combine = (block: string) => (body.length > 0 ? `${body}\n\n${block}` : block);
  const fits = (text: string) => maxBytes === undefined || reserved + utf8ByteLength(`${text}\n`) <= maxBytes;

  const bodyAlreadyOver = maxBytes !== undefined && reserved + utf8ByteLength(`${body}\n`) > maxBytes;
  if (bodyAlreadyOver || maxBytes === undefined) {
    const block = renderLinksBlock({
      related: opts.related,
      includeRelatedLine: true,
      sessionLine: opts.sessionLine,
      issueLine: opts.issueLine,
    });
    return { content: combine(block), includedRelated: [...opts.related], trimmedRelatedCount: 0 };
  }

  const kept = [...opts.related];
  let block = renderLinksBlock({
    related: kept,
    includeRelatedLine: true,
    sessionLine: opts.sessionLine,
    issueLine: opts.issueLine,
  });
  while (!fits(combine(block)) && kept.length > 0) {
    kept.pop();
    block = renderLinksBlock({
      related: kept,
      includeRelatedLine: true,
      sessionLine: opts.sessionLine,
      issueLine: opts.issueLine,
    });
  }

  if (!fits(combine(block)) && kept.length === 0) {
    const compact = renderLinksBlock({
      related: [],
      includeRelatedLine: false,
      sessionLine: opts.sessionLine,
      issueLine: opts.issueLine,
    });
    if (fits(combine(compact))) {
      block = compact;
    }
  }

  return {
    content: combine(block),
    includedRelated: kept,
    trimmedRelatedCount: opts.related.length - kept.length,
  };
}

/**
 * Extracts any unmirrored session id or GitHub issue/PR URL from a memory's
 * managed `## Links` section so the reconciler (or a later update) can swap it
 * for the vault page once mirrored.
 */
export function extractPendingLinks(content: string): { sessionId?: string; issue?: ParsedIssueRef } {
  const { links } = splitLinksSection(content);
  if (!links) return {};
  const pending: { sessionId?: string; issue?: ParsedIssueRef } = {};
  if (links.session.kind === "unmirrored") pending.sessionId = links.session.sessionId;
  if (links.issue.kind === "url") pending.issue = links.issue.ref;
  return pending;
}

/**
 * Swaps pending unmirrored session ids and/or GitHub issue/PR URLs in a
 * memory's managed `## Links` section for their mirrored vault pages.
 */
export function replacePendingLinks(
  content: string,
  resolved: { sessionPage?: string; issuePage?: string }
): string {
  const { body, links } = splitLinksSection(content);
  if (!links) return content;

  let changed = false;
  let nextSession = links.session;
  let nextIssue = links.issue;

  if (resolved.sessionPage && links.session.kind === "unmirrored") {
    nextSession = { kind: "page", label: stemOfPath(resolved.sessionPage), path: resolved.sessionPage };
    changed = true;
  }
  if (resolved.issuePage && links.issue.kind === "url") {
    nextIssue = { kind: "page", label: links.issue.ref.label, path: resolved.issuePage };
    changed = true;
  }
  if (!changed) return content;

  const lines: string[] = [];
  if (links.relatedLine !== null) lines.push(`- Related: ${links.relatedLine}`);
  lines.push(formatSessionLine(nextSession), formatIssueLine(nextIssue));
  const block = `${MEMORY_LINKS_HEADING}\n\n${lines.join("\n")}`;
  return body.length > 0 ? `${body}\n\n${block}` : block;
}

/**
 * Trims a trailing `## Links` section (if present) to fit within `maxBytes`
 * given `frontmatterBytes`. Used by the mirror writer when the exact
 * frontmatter size is known.
 */
export function trimLinksForMirrorCap(
  content: string,
  frontmatterBytes: number,
  maxBytes: number
): string | null {
  const { body, links } = splitLinksSection(content);
  if (!links) return null;
  if (frontmatterBytes + utf8ByteLength(`${body}\n`) > maxBytes) return null;

  const sessionLine = formatSessionLine(links.session);
  const issueLine = formatIssueLine(links.issue);

  // Split existing `- Related: [a](a.md), [b](b.md)` items while respecting escaped brackets.
  const relatedItems =
    links.relatedLine && links.relatedLine !== "none"
      ? [...links.relatedLine.matchAll(/\[(?:\\.|[^\]])*\]\([^)]+\)/g)].map((m) => m[0])
      : [];

  const combine = (block: string) => (body.length > 0 ? `${body}\n\n${block}` : block);
  const fits = (text: string) => frontmatterBytes + utf8ByteLength(`${text}\n`) <= maxBytes;

  const kept = [...relatedItems];
  const render = (includeRelated: boolean) => {
    const lines: string[] = [];
    if (includeRelated) lines.push(kept.length > 0 ? `- Related: ${kept.join(", ")}` : "- Related: none");
    lines.push(sessionLine, issueLine);
    return `${MEMORY_LINKS_HEADING}\n\n${lines.join("\n")}`;
  };

  while (kept.length > 0 && !fits(combine(render(true)))) {
    kept.pop();
  }
  const withRelated = combine(render(true));
  if (fits(withRelated)) return withRelated;

  const withoutRelated = combine(render(false));
  if (fits(withoutRelated)) return withoutRelated;

  return null;
}
