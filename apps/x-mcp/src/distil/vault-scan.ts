import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { parseBody, type Entry } from "./compose";

/** An ingested X post, read back from `SOURCES/`. */
export interface XSource {
  /** Path-qualified wikilink target, no extension: `SOURCES/x_example_handle_111`. */
  link: string;
  /** Frontmatter `title`: the text of a markdown link to this note. */
  title: string;
  postId: string;
  handle: string;
  /** `YYYY-MM-DD`, or empty when the note has no date. */
  published: string;
  url: string;
  text: string;
}

/** A distilled subject memory (`MEMORY/reference_x_<slug>.md`). */
export interface Subject {
  slug: string;
  title: string;
  description: string;
  topics: string[];
  summary: string;
  entries: Entry[];
  tail?: string;
}

export const SUBJECT_FILE_PREFIX = "reference_x_";

const STATUS_URL = /(?:x|twitter)\.com\/([^/\s"]+)\/status\/(\d+)/i;
const MEDIA_EMBED = /(?:!\[\[[^\]]*\]\]|!\[[^\]\n]*\]\((?:\.\.\/)?(?:SOURCES\/)?attachments\/[^)\n]*\))\n?/g;
const WIKILINK = /(?<!!)\[\[([^\]|#]+?)(?:[|#][^\]]*)?\]\]/g;
/** `[text](../SOURCES/x.md#anchor)`; an image and a URL are not note links. */
const MARKDOWN_LINK = /(?<!!)\[[^\]\n]*\]\(<?(?:\.\.\/)?([^)#\s>]+?)\.md(?:#[^)\s>]*)?>?\)/g;

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function decode(target: string): string {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

interface Page {
  front: string;
  body: string;
}

function split(text: string): Page {
  const clean = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  if (!clean.startsWith("---\n")) return { front: "", body: clean };
  const end = clean.indexOf("\n---", 3);
  if (end === -1) return { front: "", body: clean };
  return { front: clean.slice(4, end), body: clean.slice(end + 4).replace(/^\n/, "") };
}

function unquote(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

function scalar(front: string, key: string): string {
  const match = front.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"));
  return match ? unquote(match[1]) : "";
}

function list(front: string, key: string): string[] {
  const inline = front.match(new RegExp(`^${key}:[ \\t]*\\[(.*)\\][ \\t]*$`, "m"));
  if (inline) return inline[1].split(",").map(unquote).filter(Boolean);
  const lines = front.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^${key}:[ \\t]*$`).test(line));
  if (start === -1) return [];
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const item = line.match(/^\s+-\s+(.*)$/);
    if (!item) break;
    items.push(unquote(item[1]));
  }
  return items;
}

async function markdownNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function isXNote(front: string): boolean {
  if (list(front, "tags").some((tag) => tag.toLowerCase() === "twitter")) return true;
  return /^(x|x \(twitter\)|twitter)$/i.test(scalar(front, "platform"));
}

/** Every X post in `SOURCES/` (the defined shape and the older Web Clipper clips), oldest first. */
export async function scanXSources(vault: string): Promise<XSource[]> {
  const dir = path.join(vault, "SOURCES");
  const sources: XSource[] = [];
  for (const name of await markdownNames(dir)) {
    const { front, body } = split(await readFile(path.join(dir, name), "utf8"));
    if (front === "" || !isXNote(front)) continue;

    const url = scalar(front, "source") || scalar(front, "resource");
    const fromUrl = url.match(STATUS_URL);
    sources.push({
      link: `SOURCES/${name.replace(/\.md$/, "")}`,
      title: scalar(front, "title"),
      postId: scalar(front, "post_id") || fromUrl?.[2] || "",
      handle: scalar(front, "handle").replace(/^@/, "") || fromUrl?.[1] || "",
      published: (scalar(front, "published") || scalar(front, "timestamp")).slice(0, 10),
      url,
      text: body.replace(MEDIA_EMBED, "").replace(/\n{3,}/g, "\n\n").trim(),
    });
  }
  return sources.sort((a, b) => a.published.localeCompare(b.published) || a.link.localeCompare(b.link));
}

export function slugFromFileName(name: string): string {
  return name.slice(SUBJECT_FILE_PREFIX.length).replace(/\.md$/, "").replace(/_/g, "-");
}

/** The distilled subject memories already in the vault. */
export async function scanSubjects(vault: string): Promise<Subject[]> {
  const dir = path.join(vault, "MEMORY");
  const subjects: Subject[] = [];
  for (const name of await markdownNames(dir)) {
    if (!name.startsWith(SUBJECT_FILE_PREFIX)) continue;
    const { front, body } = split(await readFile(path.join(dir, name), "utf8"));
    const parsed = parseBody(body);
    const subject: Subject = {
      slug: slugFromFileName(name),
      title: parsed.title,
      description: scalar(front, "description"),
      topics: list(front, "topics"),
      summary: parsed.summary,
      entries: parsed.entries,
    };
    if (parsed.tail) subject.tail = parsed.tail;
    subjects.push(subject);
  }
  return subjects.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Topic slugs the vault's reference memories already use: the hubs a new subject may join. */
export async function scanReferenceTopics(vault: string): Promise<string[]> {
  const dir = path.join(vault, "MEMORY");
  const topics = new Set<string>(["ai-reference"]);
  for (const name of await markdownNames(dir)) {
    if (!name.startsWith("reference_")) continue;
    const { front } = split(await readFile(path.join(dir, name), "utf8"));
    for (const topic of list(front, "topics")) topics.add(topic);
  }
  return [...topics].sort();
}

/** Every `SOURCES/` note any memory links, by vault path without extension, whether a wikilink or a markdown link. */
export async function linkedSourceTargets(vault: string): Promise<Set<string>> {
  const dir = path.join(vault, "MEMORY");
  const linked = new Set<string>();
  for (const name of await markdownNames(dir)) {
    const text = await readFile(path.join(dir, name), "utf8");
    const targets = [
      ...[...text.matchAll(WIKILINK)].map((match) => match[1].trim().replace(/\.md$/, "")),
      ...[...text.matchAll(MARKDOWN_LINK)].filter((match) => !URL_SCHEME.test(match[1])).map((match) => decode(match[1])),
    ];
    for (const target of targets) {
      if (target.startsWith("SOURCES/") && !target.startsWith("SOURCES/attachments/")) linked.add(target);
    }
  }
  return linked;
}
