import { access } from "node:fs/promises";
import path from "node:path";

import type { ThreadResult } from "../scrapers/thread-scraper";
import type { TwitterPost } from "../types";
import { scanKnownPosts } from "./dedupe";
import { expandLinks, isThin, type DefuddleRunner } from "./expand";
import { collectLinks, type LinkResolver } from "./links";
import { planMedia } from "./media";
import { buildSourceFile } from "./source-file";

export const INBOX_DIR = "00.INBOX";

export interface IngestDeps {
  /** The post's permalink page: its full copy and the author's later posts. */
  scrapeThread: (post: TwitterPost) => Promise<ThreadResult>;
  defuddle: DefuddleRunner;
  /** Expands a t.co link to the address it points at; resolveShortLink in production. */
  resolveLink: LinkResolver;
  download: (url: string) => Promise<Uint8Array>;
  now: () => Date;
}

export interface PlannedFile {
  /** Vault-relative. */
  path: string;
  data: string | Uint8Array;
}

export interface IngestPlan {
  files: PlannedFile[];
  written: { postId: string; handle: string; path: string }[];
  skipped: { postId: string; reason: string }[];
  warnings: string[];
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** The bookmark list cuts a long post at "Show more"; the permalink copy is whole. */
export function fuller(listed: TwitterPost, permalink?: TwitterPost): TwitterPost {
  if (!permalink || permalink.content.length <= listed.content.length) return listed;
  return {
    ...listed,
    content: permalink.content,
    media: permalink.media.length >= listed.media.length ? permalink.media : listed.media,
    links: [...new Set([...(listed.links ?? []), ...(permalink.links ?? [])])],
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Turns scraped posts into the files to write. Dedupe comes first: a post the
 * vault already holds costs no thread scrape, no article fetch and no download.
 * Nothing here touches the vault; `dryRun` also skips the image downloads and
 * plans the same files the real run will write.
 */
export async function planIngest(
  posts: TwitterPost[],
  vault: string,
  deps: IngestDeps,
  options: { dryRun?: boolean } = {}
): Promise<IngestPlan> {
  const known = await scanKnownPosts(vault);
  const plan: IngestPlan = { files: [], written: [], skipped: [], warnings: [] };

  for (const listed of posts) {
    let post = listed;
    if (!/^\d+$/.test(post.postId) || !post.author.username) {
      plan.skipped.push({ postId: post.postId, reason: "no post id or handle" });
      continue;
    }
    if (known.has({ postId: post.postId, url: post.url })) {
      plan.skipped.push({ postId: post.postId, reason: "already in the vault" });
      continue;
    }
    known.add({ postId: post.postId, url: post.url });

    let thread: TwitterPost[] = [];
    try {
      const result = await deps.scrapeThread(post);
      thread = result.thread;
      post = fuller(post, result.focal);
    } catch (error) {
      plan.warnings.push(`${post.postId}: thread not read (${describe(error)})`);
    }

    const links = await collectLinks([post, ...thread], deps.resolveLink, (url, error) =>
      plan.warnings.push(`${post.postId}: link not expanded ${url} (${describe(error)})`)
    );
    const linked = isThin([post.content, ...thread.map((part) => part.content)], links)
      ? await expandLinks(links, deps.defuddle)
      : [];

    const attachments = new Map<string, string>();
    const imageFiles: PlannedFile[] = [];
    for (const media of [post, ...thread].flatMap(planMedia)) {
      if (await exists(path.join(vault, media.path))) {
        attachments.set(media.url, media.path);
        continue;
      }
      if (options.dryRun) {
        attachments.set(media.url, media.path);
        imageFiles.push({ path: media.path, data: new Uint8Array(0) });
        continue;
      }
      try {
        imageFiles.push({ path: media.path, data: await deps.download(media.url) });
        attachments.set(media.url, media.path);
      } catch (error) {
        plan.warnings.push(`${post.postId}: image not saved (${describe(error)})`);
      }
    }

    const source = buildSourceFile({ post, thread, linked, links, attachments, ingestedAt: deps.now() });
    const notePath = `${INBOX_DIR}/${source.fileName}`;
    plan.files.push({ path: notePath, data: source.content }, ...imageFiles);
    plan.written.push({ postId: post.postId, handle: post.author.username, path: notePath });
  }

  return plan;
}
