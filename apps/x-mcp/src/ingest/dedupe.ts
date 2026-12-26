import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface PostRef {
  postId: string;
  url: string;
}

const STATUS_ID = /\/status\/(\d+)/;

/** x.com / twitter.com / www / mobile and tracking query strings all name one post. */
export function normaliseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^(www|mobile)\./, "").replace(/^twitter\.com$/, "x.com");
    return `${host}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

function frontmatter(text: string): string {
  const body = text.replace(/^﻿/, "");
  if (!body.startsWith("---\n")) return "";
  const end = body.indexOf("\n---", 3);
  return end === -1 ? "" : body.slice(4, end);
}

function scalar(front: string, key: string): string {
  const match = front.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"));
  return match ? match[1].trim().replace(/^["']|["']$/g, "") : "";
}

/** The posts the vault already holds, by `post_id` and by `source` URL (old clips have no `post_id`). */
export class KnownPosts {
  private readonly ids = new Set<string>();
  private readonly urls = new Set<string>();

  add(ref: PostRef): void {
    if (ref.postId) this.ids.add(ref.postId);
    if (ref.url) {
      this.urls.add(normaliseUrl(ref.url));
      const id = ref.url.match(STATUS_ID)?.[1];
      if (id) this.ids.add(id);
    }
  }

  has(ref: PostRef): boolean {
    return (
      (ref.postId !== "" && this.ids.has(ref.postId)) ||
      (ref.url !== "" && this.urls.has(normaliseUrl(ref.url)))
    );
  }
}

async function scanFolder(dir: string, known: KnownPosts): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const front = frontmatter(await readFile(path.join(dir, entry.name), "utf8"));
    if (front === "") continue;
    known.add({
      postId: scalar(front, "post_id"),
      url: scalar(front, "source") || scalar(front, "resource"),
    });
  }
}

/** Reads `SOURCES/`, `00.INBOX/` and `INBOX/` (top level only; `SOURCES/attachments/` holds no notes). */
export async function scanKnownPosts(vault: string): Promise<KnownPosts> {
  const known = new KnownPosts();
  for (const folder of ["SOURCES", "00.INBOX", "INBOX"]) {
    await scanFolder(path.join(vault, folder), known);
  }
  return known;
}
