import { Page } from "playwright";

import { isSignedOutUrl, SessionError } from "../behaviors/login";
import { selectThread, MAX_THREAD_POSTS } from "../ingest/thread";
import { TwitterPost } from "../types";
import { dismissPopups, waitForTwitterReady } from "./utils";
import { scrapePosts } from "./post-scraper";

/**
 * The author's own continuation of `post`, read off its permalink page. The page
 * shows the conversation top-down, so the author's later posts are on screen
 * after at most a few scrolls; other people's replies are filtered out.
 */
export interface ThreadResult {
  /** The post as its permalink shows it: full text, where the bookmark list cuts a long post off. */
  focal?: TwitterPost;
  thread: TwitterPost[];
}

async function readPermalinkPosts(page: Page, url: string): Promise<TwitterPost[]> {
  await page.goto(url);
  await waitForTwitterReady(page);
  await dismissPopups(page);

  const landed = page.url();
  if (isSignedOutUrl(landed)) {
    throw new SessionError(`Signed out reading ${url}: landed on ${landed}`);
  }

  return scrapePosts(page, { maxPosts: MAX_THREAD_POSTS * 2, scrollTimeout: 8000 });
}

export async function scrapeThread(page: Page, post: TwitterPost): Promise<ThreadResult> {
  const scraped = await readPermalinkPosts(page, post.url);
  return {
    focal: scraped.find((candidate) => candidate.postId === post.postId),
    thread: selectThread(post, scraped),
  };
}

/**
 * A post known only by its URL, as `save_post` gets it: the post as its own
 * permalink shows it, and (unless `thread` is off) the author's continuation.
 * Read-only: it navigates and scrapes, nothing is clicked.
 */
export async function scrapePermalink(
  page: Page,
  request: { url: string; postId: string; thread: boolean }
): Promise<ThreadResult & { focal: TwitterPost }> {
  const scraped = await readPermalinkPosts(page, request.url);
  const focal = scraped.find((candidate) => candidate.postId === request.postId);
  if (!focal) {
    throw new Error(
      `post ${request.postId} was not on its page ${request.url} (deleted, protected, or X changed its markup)`
    );
  }
  return { focal, thread: request.thread ? selectThread(focal, scraped) : [] };
}
