import type { TwitterPost } from "../types";
import { safeHandle } from "./source-file";

export const ATTACHMENTS_DIR = "SOURCES/attachments";
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

const EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "webp"]);
const MEDIA_HOST = /(^|\.)twimg\.com$/i;

export interface PlannedMedia {
  /** Where to download from. */
  url: string;
  fileName: string;
  /** Vault-relative path. */
  path: string;
}

/** `x_<handle>_<post_id>_<n>.<ext>`: deterministic, so a re-run finds the file it wrote last time. */
export function attachmentName(handle: string, postId: string, index: number, url: string): string {
  let extension = "jpg";
  try {
    const parsed = new URL(url);
    const fromFormat = parsed.searchParams.get("format")?.toLowerCase();
    const fromPath = parsed.pathname.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
    const candidate = fromFormat ?? fromPath;
    if (candidate && EXTENSIONS.has(candidate)) extension = candidate;
  } catch {
    // keep jpg
  }
  return `x_${safeHandle(handle)}_${postId}_${index}.${extension}`;
}

/** Images, and a video's poster. A video's own source is a blob: URL and is not fetchable. */
export function planMedia(post: TwitterPost): PlannedMedia[] {
  const urls: string[] = [];
  for (const item of post.media) {
    if (item.type === "image") urls.push(item.url);
    else if (item.thumbnailUrl) urls.push(item.thumbnailUrl);
  }
  return urls.map((url, offset) => {
    const fileName = attachmentName(post.author.username, post.postId, offset + 1, url);
    return { url, fileName, path: `${ATTACHMENTS_DIR}/${fileName}` };
  });
}

export type Fetcher = (url: string) => Promise<Response>;

/** Download one image from X's media CDN only; https, an image content type, a size cap. */
export async function fetchImage(url: string, fetcher: Fetcher = (u) => fetch(u)): Promise<Uint8Array> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${url} is not an X media host`);
  }
  if (parsed.protocol !== "https:" || !MEDIA_HOST.test(parsed.hostname)) {
    throw new Error(`${url} is not an X media host`);
  }
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  if (!(response.headers.get("content-type") ?? "").startsWith("image/")) {
    throw new Error(`${url} is not an image`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error(`${url} is too large (${bytes.byteLength} bytes)`);
  return bytes;
}
