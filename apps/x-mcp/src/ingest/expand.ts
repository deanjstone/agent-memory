import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { LinkedArticle } from "./source-file";

const execFileAsync = promisify(execFile);

/** Post text (URLs stripped) shorter than this, with an off-X link, is a pointer rather than content. */
export const THIN_TEXT_THRESHOLD = 150;
export const MAX_LINKED_ARTICLES = 2;
const MAX_LINK_ATTEMPTS = 4;

const URL_TOKEN = /https?:\/\/\S+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S*/gi;
const X_DISPLAY = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com(?:\/|$)/i;
const MEDIA_HOST = /(^|\.)twimg\.com$/i;

export interface Anchor {
  href: string;
  text: string;
}

/**
 * Off-X links from a post's anchors. X wraps every link in t.co, so the href is
 * the only fetchable address and the visible text is what says where it goes:
 * text naming an x.com page, a @mention or a #tag is not an article.
 */
export function externalLinks(anchors: Anchor[]): string[] {
  const links: string[] = [];
  for (const { href, text } of anchors) {
    let parsed: URL;
    try {
      parsed = new URL(href);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    if (MEDIA_HOST.test(parsed.hostname)) continue;
    const label = text.trim();
    if (label.startsWith("@") || label.startsWith("#") || X_DISPLAY.test(label)) continue;
    if (/^(?:www\.|mobile\.)?(?:x|twitter)\.com$/i.test(parsed.hostname)) continue;
    if (!links.includes(href)) links.push(href);
  }
  return links;
}

export function isThin(texts: string[], links: string[]): boolean {
  if (links.length === 0) return false;
  const stripped = texts.join(" ").replace(URL_TOKEN, "").replace(/\s+/g, " ").trim();
  return stripped.length < THIN_TEXT_THRESHOLD;
}

export type DefuddleRunner = (url: string) => Promise<string | null>;

/** `npx defuddle parse <url> --md`; null on any failure, because an unreachable article must not lose the post. */
export const runDefuddle: DefuddleRunner = async (url) => {
  try {
    const { stdout } = await execFileAsync("npx", ["--yes", "defuddle", "parse", url, "--md"], {
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim() === "" ? null : stdout;
  } catch (error) {
    console.error(`defuddle failed for ${url}: ${error instanceof Error ? error.message : error}`);
    return null;
  }
};

export async function expandLinks(links: string[], run: DefuddleRunner): Promise<LinkedArticle[]> {
  const articles: LinkedArticle[] = [];
  for (const url of links.slice(0, MAX_LINK_ATTEMPTS)) {
    if (articles.length >= MAX_LINKED_ARTICLES) break;
    const markdown = (await run(url))?.trim();
    if (markdown) articles.push({ url, markdown });
  }
  return articles;
}
