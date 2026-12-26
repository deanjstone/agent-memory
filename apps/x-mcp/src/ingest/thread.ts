import type { TwitterPost } from "../types";

export const MAX_THREAD_POSTS = 25;
/** A thread is written in one sitting; the same author's post days later is just another post. */
export const THREAD_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The author's own continuation of `focal`: their self-reply chain.
 *
 * `scraped` is the permalink page in page order. X shows the author's
 * continuation straight under the post, before anyone else's replies, and an
 * author's reply to another user sits under that user's reply. So the chain is
 * the run of the author's posts that follows `focal` with nobody else's post in
 * between, each later than the one before and within a day of `focal`; it ends
 * at the first post that is not that. Everything above `focal` is ignored, and
 * if `focal` is not on the page there is no chain to trace.
 */
export function selectThread(focal: TwitterPost, scraped: TwitterPost[]): TwitterPost[] {
  const author = focal.author.username.toLowerCase();
  const start = scraped.findIndex((candidate) => candidate.postId === focal.postId);
  if (start === -1 || !/^\d+$/.test(focal.postId)) return [];

  const chain: TwitterPost[] = [];
  let previousId = BigInt(focal.postId);

  for (const candidate of scraped.slice(start + 1)) {
    if (!/^\d+$/.test(candidate.postId)) break;
    const id = BigInt(candidate.postId);
    if (id === previousId) continue;
    if (candidate.author.username.toLowerCase() !== author) break;
    if (id < previousId) break;
    if (candidate.timestamp.getTime() - focal.timestamp.getTime() > THREAD_WINDOW_MS) break;
    chain.push(candidate);
    previousId = id;
    if (chain.length >= MAX_THREAD_POSTS) break;
  }

  return chain;
}
