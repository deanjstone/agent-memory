import type { LinkResolver } from "./ingest/links";
import { TwitterPost } from "./types";

export interface BookmarkQuotedPostJson {
  id: string;
  url: string;
  text: string;
  author: { username: string; displayName: string };
  links: string[];
}

export interface BookmarkJson {
  id: string;
  url: string;
  text: string;
  createdAt: string;
  author: { username: string; name: string; displayName: string };
  media: TwitterPost["media"];
  metrics: TwitterPost["metrics"];
  /** Off-X addresses the post points at, t.co expanded to where they go. Empty when there are none. */
  links: string[];
  /** Present only when the bookmark quotes another post: that post's text, URL and links. */
  quotedPost?: BookmarkQuotedPostJson;
}

/** The bookmark list shows a long post cut short; the text ends with an ellipsis or "Show more". */
const LIST_CUT_OFF = /(?:…|\.\.\.|Show more)\s*$/i;

/** Whether the text the bookmark list shows looks cut short, so the permalink copy is worth reading. */
export function isListCutOff(content: string): boolean {
  return LIST_CUT_OFF.test(content.trim());
}

/**
 * Expands each link to its final address, in order, dropping repeats. A link the
 * resolver cannot follow stays as it was, so a bookmark never loses a link it had.
 */
async function resolveLinks(links: string[] | undefined, resolveLink: LinkResolver): Promise<string[]> {
  const resolved: string[] = [];
  for (const link of links ?? []) {
    const finalUrl = await resolveLink(link);
    if (!resolved.includes(finalUrl)) resolved.push(finalUrl);
  }
  return resolved;
}

/**
 * Serialise a scraped post into the bookmark-export shape.
 *
 * These field names are not arbitrary. The retired `x_bookmarks_ingest.mjs`
 * normalised an export with a defensive `pick()` over several known shapes, and
 * this object hits the paths it understood — `id`, `text`, `createdAt`,
 * `author.username`, `author.name`, `media` — so a `scrape_bookmarks` result (or
 * `cli bookmarks --out`) stays a drop-in for anything reading a twitter-web-exporter
 * style export. The vault path is now `cli ingest`, which does not use this shape.
 * `displayName` is carried alongside `name` because the rest of this package
 * spells it that way; the duplication is deliberate, not an oversight.
 *
 * `text` is deliberately NOT truncated. The discovery tools abbreviate their
 * post previews to 100 characters, but bookmarks are destined for
 * `inbox-process`, which needs the real body.
 *
 * `links` holds every off-X address the post carries, card and inline alike, with
 * each t.co expanded through `resolveLink` (`resolveShortLink` in production; the
 * default leaves t.co as it is).
 */
export async function toBookmarkJson(
  post: TwitterPost,
  resolveLink: LinkResolver = async (url) => url
): Promise<BookmarkJson> {
  const json: BookmarkJson = {
    id: post.postId,
    url: post.url,
    text: post.content,
    createdAt:
      post.timestamp instanceof Date ? post.timestamp.toISOString() : String(post.timestamp),
    author: {
      username: post.author.username,
      name: post.author.displayName,
      displayName: post.author.displayName,
    },
    media: post.media,
    metrics: post.metrics,
    links: await resolveLinks(post.links, resolveLink),
  };

  if (post.quotedPost) {
    const quoted = post.quotedPost;
    json.quotedPost = {
      id: quoted.postId,
      url: quoted.url,
      text: quoted.content,
      author: { username: quoted.author.username, displayName: quoted.author.displayName },
      links: await resolveLinks(quoted.links, resolveLink),
    };
  }

  return json;
}

/** `toBookmarkJson` over a list, in order. */
export async function toBookmarkJsonList(
  posts: TwitterPost[],
  resolveLink: LinkResolver = async (url) => url
): Promise<BookmarkJson[]> {
  const exports: BookmarkJson[] = [];
  for (const post of posts) {
    exports.push(await toBookmarkJson(post, resolveLink));
  }
  return exports;
}
