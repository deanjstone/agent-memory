/** A `/status/` link inside a tweet article, as the page reports it. */
export interface StatusAnchor {
  href: string;
  /** The link wraps a `<time>`: X's timestamp link, which is the post's permalink. */
  hasTime: boolean;
  /** The link sits inside a quoted-post card, not the post's own body. */
  inQuote: boolean;
}

const PERMALINK = /^\/[^/]+\/status\/\d+\/?$/;

/**
 * The permalink of the post an article shows. A quote post also holds the quoted
 * post's links, and `/analytics` or `/photo/1` links hold the same id, so the first
 * `/status/` link is not safe: it can name the quoted (older) post, which files the
 * bookmark under the wrong id and drops the real one.
 */
export function pickPostHref(anchors: StatusAnchor[]): string | null {
  const permalinks = anchors.filter((candidate) => PERMALINK.test(candidate.href));
  const match =
    permalinks.find((candidate) => candidate.hasTime && !candidate.inQuote) ??
    permalinks.find((candidate) => !candidate.inQuote) ??
    permalinks.find((candidate) => candidate.hasTime) ??
    permalinks[0] ??
    anchors[0];

  return match?.href ?? null;
}
