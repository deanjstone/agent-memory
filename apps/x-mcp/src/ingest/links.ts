import type { TwitterPost } from "../types";

const MAX_HOPS = 5;
const RESOLVE_TIMEOUT_MS = 8000;

const SHORTENER_HOST = /^t\.co$/i;
const X_HOST = /^(?:www\.|mobile\.)?(?:x|twitter)\.com$/i;
const MEDIA_HOST = /(^|\.)twimg\.com$/i;
/** A URL written out in the post text. Trailing sentence punctuation is trimmed after the match. */
const TEXT_URL = /https?:\/\/[^\s<>"']+/gi;
/** What X appends to a URL it shows cut off, in the text the page exposes. */
const CUT_OFF = /[…]|\.\.\.$/;

type FetchFn = (url: string, init: { method: string; redirect: "manual"; signal: AbortSignal }) => Promise<Response>;

/** A function that turns a t.co link into the address it points at; anything else comes back unchanged. */
export type LinkResolver = (url: string) => Promise<string>;

/**
 * Follows t.co redirects one hop at a time without fetching the target page.
 * Returns the last URL it could reach: a failed, timed-out or non-redirecting
 * hop keeps whatever it had, so the note still records the link.
 */
export async function resolveShortLink(url: string, fetchFn: FetchFn = fetch as FetchFn): Promise<string> {
  let current = url;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    let host: string;
    try {
      host = new URL(current).hostname;
    } catch {
      return current;
    }
    if (!SHORTENER_HOST.test(host)) return current;

    let location: string | null;
    try {
      const response = await fetchFn(current, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
      });
      location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    } catch {
      return current;
    }
    if (!location) return current;
    try {
      current = new URL(location, current).toString();
    } catch {
      return current;
    }
  }
  return current;
}

function textUrls(content: string): string[] {
  const urls: string[] = [];
  for (const match of content.matchAll(TEXT_URL)) {
    if (CUT_OFF.test(match[0])) continue;
    urls.push(match[0].replace(/[.,;:!?)\]}'"]+$/, ""));
  }
  return urls;
}

/** Compares links without the spelling differences between a display URL and a redirect target. */
function identity(url: string): string {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.hostname.toLowerCase().replace(/^www\./, "")}${pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function isArticleUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  return !X_HOST.test(parsed.hostname) && !MEDIA_HOST.test(parsed.hostname);
}

/**
 * Every off-X link in `posts`, real addresses in first-seen order: the anchor
 * hrefs the scraper kept (t.co, expanded here) and any complete URL written in
 * the text. X's own pages and media hosts are not links worth keeping.
 */
export async function collectLinks(
  posts: TwitterPost[],
  resolve: LinkResolver,
  onFailure: (url: string, error: unknown) => void = () => {}
): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  const resolved = new Map<string, string>();

  for (const post of posts) {
    for (const candidate of [...(post.links ?? []), ...textUrls(post.content)]) {
      let real = resolved.get(candidate);
      if (real === undefined) {
        real = candidate;
        try {
          real = await resolve(candidate);
        } catch (error) {
          onFailure(candidate, error);
        }
        resolved.set(candidate, real);
      }
      if (!isArticleUrl(real)) continue;
      const key = identity(real);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(real);
    }
  }
  return found;
}
