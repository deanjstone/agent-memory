import { decodeLinkPath, encodeLinkPath, LINK_STYLE, type LinkStyle } from "../link-style";

/**
 * The body of a distilled subject memory: a title, a summary, and one line per
 * ingested post under `## Posts`. The summary is the model's; the post lines and
 * the size cap are code, so a link is never lost to a long summary.
 */

/**
 * A mirror page may be 4096 bytes in all (context#313) and the frontmatter it
 * adds around the body is about 350. The slack covers a long description and
 * topic list.
 */
export const BODY_BUDGET_BYTES = 3500;

export interface Entry {
  /** Vault path without extension, e.g. `SOURCES/x_example_handle_111`. */
  link: string;
  /** Text of a markdown link; the file name when absent. Wikilinks carry none. */
  title?: string;
  /** One line about the post; empty once it has been shortened away to fit. */
  gist: string;
}

export interface Body {
  title: string;
  summary: string;
  entries: Entry[];
  /** Hand-added sections after `## Posts`, kept verbatim. */
  tail?: string;
}

const POSTS_HEADING = "## Posts";
const ENTRY_LINE = /^- \[\[([^\]]+)\]\](?: — (.*))?$/;
/** `- [title](../SOURCES/x.md#anchor) — gist`: the `../` and the anchor are optional. */
const MARKDOWN_ENTRY_LINE = /^- \[((?:\\.|[^\]\\])*)\]\(<?(?:\.\.\/)?([^)#\s>]+?)\.md(?:#[^)\s>]*)?>?\)(?: — (.*))?$/;

const escapeText = (text: string): string => text.replace(/([[\]])/g, "\\$1");
const unescapeText = (text: string): string => text.replace(/\\([[\]])/g, "$1");

/** The link to a vault note (`SOURCES/x`, no extension) from a page in `MEMORY/`. */
export function renderLink(entry: Pick<Entry, "link" | "title">, style: LinkStyle = LINK_STYLE): string {
  if (style === "wikilink") return `[[${entry.link}]]`;
  const stem = entry.link.slice(entry.link.lastIndexOf("/") + 1);
  return `[${escapeText(entry.title?.trim() || stem)}](../${encodeLinkPath(entry.link)}.md)`;
}

function renderEntry(entry: Entry, style: LinkStyle): string {
  const link = renderLink(entry, style);
  return entry.gist ? `- ${link} — ${entry.gist}` : `- ${link}`;
}

export function renderBody(body: Body, style: LinkStyle = LINK_STYLE): string {
  const parts = [`# ${body.title}`, body.summary, `${POSTS_HEADING}\n\n${body.entries.map((e) => renderEntry(e, style)).join("\n")}`];
  const tail = body.tail?.trim();
  if (tail) parts.push(tail);
  return `${parts.join("\n\n")}\n`;
}

export function parseBody(text: string): Body {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const titleAt = lines.findIndex((line) => line.startsWith("# "));
  const postsAt = lines.findIndex((line) => line.trim() === POSTS_HEADING);
  const summaryEnd = postsAt === -1 ? lines.length : postsAt;
  const title = titleAt === -1 ? "" : lines[titleAt].slice(2).trim();
  const summary = lines.slice(titleAt === -1 ? 0 : titleAt + 1, summaryEnd).join("\n").trim();

  const entries: Entry[] = [];
  let tailStart = lines.length;
  for (let i = postsAt === -1 ? lines.length : postsAt + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      tailStart = i;
      break;
    }
    const match = lines[i].match(ENTRY_LINE);
    if (match) {
      entries.push({ link: match[1], gist: (match[2] ?? "").trim() });
      continue;
    }
    const markdown = lines[i].match(MARKDOWN_ENTRY_LINE);
    if (markdown) entries.push({ link: decodeLinkPath(markdown[2]), title: unescapeText(markdown[1]), gist: (markdown[3] ?? "").trim() });
  }
  const tail = lines.slice(tailStart).join("\n").trim();
  const body: Body = { title, summary, entries };
  if (tail) body.tail = tail;
  return body;
}

export interface Fitted {
  body: string;
  /** False when even links alone are over budget: the caller starts a continuation page. */
  fits: boolean;
}

/** Drops gists, oldest first, until the page is under budget. A link is never dropped. */
export function fitBody(body: Body, budget = BODY_BUDGET_BYTES, style: LinkStyle = LINK_STYLE): Fitted {
  const entries = body.entries.map((entry) => ({ ...entry }));
  let rendered = renderBody({ ...body, entries }, style);
  for (const entry of entries) {
    if (Buffer.byteLength(rendered) <= budget) break;
    entry.gist = "";
    rendered = renderBody({ ...body, entries }, style);
  }
  return { body: rendered, fits: Buffer.byteLength(rendered) <= budget };
}
