import { Page } from "playwright";
import { TwitterPost, ScrapeOptions } from "../types";
import { waitForTwitterReady, dismissPopups } from "./utils";
import { scrapePosts } from "./post-scraper";
import { scrapePermalink } from "./thread-scraper";
import { isSignedOutUrl } from "../behaviors/login";
import { isListCutOff } from "../bookmark-json";
import { fuller } from "../ingest/plan";

/**
 * The signed-in user's own bookmarks timeline. There is no per-user variant —
 * X only ever shows you your own, which is why this takes no username.
 *
 * X moved Bookmarks under History: this URL now redirects to /i/history, which
 * opens on a Bookmarks tab with a Likes tab beside it. Navigating here and
 * following the redirect still works if X reverts, so we keep the old URL.
 */
export const BOOKMARKS_URL = "https://x.com/i/bookmarks";

/** Paths that both render the bookmarks timeline. */
const BOOKMARKS_PATHS = ["/i/bookmarks", "/i/history"];

/**
 * Raised when X bounced us into the login flow. This is the only landing that
 * means the cached Playwright auth state has expired.
 */
export class BookmarksAuthError extends Error {
  constructor(landedUrl: string) {
    super(
      `Not signed in: /i/bookmarks redirected to ${landedUrl}. ` +
        `The cached auth state has expired — re-import a session with ` +
        `\`node dist/cli.js import-cookies --from <cookies.json>\` (see README.md).`
    );
    this.name = "BookmarksAuthError";
  }
}

/**
 * Raised when /i/bookmarks landed somewhere that is neither the bookmarks
 * timeline nor the login flow. The session may be fine: X has probably moved
 * the page again, so this must not tell the operator to re-authenticate.
 */
export class BookmarksLandingError extends Error {
  constructor(landedUrl: string) {
    super(
      `Unexpected landing: /i/bookmarks redirected to ${landedUrl}, which is ` +
        `neither the bookmarks timeline nor the login flow. The session may ` +
        `still be valid — X has likely moved Bookmarks again.`
    );
    this.name = "BookmarksLandingError";
  }
}

function isBookmarksLanding(url: string): boolean {
  const { pathname } = new URL(url);
  return BOOKMARKS_PATHS.some((path) => pathname === path || pathname === `${path}/`);
}

/**
 * /i/history opens on Bookmarks, but make sure: Likes shares the page and the
 * same article markup, so scraping the wrong tab would read as bookmarks.
 */
async function ensureBookmarksTab(page: Page): Promise<void> {
  const tab = page.getByRole("tab", { name: "Bookmarks" }).first();
  if ((await tab.count()) === 0) return;
  if ((await tab.getAttribute("aria-selected")) === "true") return;

  await tab.click();
  await waitForTwitterReady(page);
}

/** How often the first cards are re-read while the list loads, and how many reads at most. */
const SETTLE_POLL_MS = 1000;
const SETTLE_MAX_POLLS = 8;

/** The permalinks of the first few cards, in page order, as the page shows them now. */
async function readTopCards(page: Page): Promise<string[]> {
  return page
    .$$eval('article[data-testid="tweet"]', (articles) =>
      articles.slice(0, 3).map((article) => {
        const stamped = article.querySelector('a[href*="/status/"] time')?.closest("a");
        return (stamped ?? article.querySelector('a[href*="/status/"]'))?.getAttribute("href") ?? "";
      })
    )
    .catch(() => []);
}

/**
 * Wait until the first cards read the same twice in a row. X can paint a stale
 * first card and swap the fresh list in a moment later; scraping the first paint
 * lists an old post first and misses the newest bookmark. Bounded, so a list that
 * keeps moving still gets scraped.
 */
async function waitForTopToSettle(page: Page): Promise<void> {
  let previous = (await readTopCards(page)).join("|");
  for (let poll = 1; poll < SETTLE_MAX_POLLS; poll += 1) {
    await page.waitForTimeout(SETTLE_POLL_MS);
    const current = (await readTopCards(page)).join("|");
    if (current === previous) return;
    previous = current;
  }
}

/**
 * Scrape the signed-in account's bookmarks, newest-bookmarked first.
 *
 * Upstream shipped `bookmark_post`/`unbookmark_post` — which *add* a bookmark
 * to a post you already have the URL of — but nothing that reads the bookmarks
 * list back. This is the missing read side, and it is the whole reason this
 * package exists.
 *
 * The bookmarks timeline (on either path) renders the same `article[data-testid="tweet"]`
 * elements as the home timeline, so once we are on the page `scrapePosts`
 * works unchanged.
 */
export async function scrapeBookmarks(
  page: Page,
  options: ScrapeOptions = {}
): Promise<TwitterPost[]> {
  await page.goto(BOOKMARKS_URL);
  await waitForTwitterReady(page);
  await dismissPopups(page);

  const landed = page.url();
  if (isSignedOutUrl(landed)) {
    throw new BookmarksAuthError(landed);
  }
  if (!isBookmarksLanding(landed)) {
    throw new BookmarksLandingError(landed);
  }

  await ensureBookmarksTab(page);

  // `scrapePosts` scroll-polls until it has maxPosts or hits scrollTimeout
  // (30s by default), so on an empty bookmarks list it would spin for the full
  // timeout before returning []. Check for a single article first and bail out
  // cheaply when there is genuinely nothing to read.
  const firstPost = await page
    .waitForSelector('article[data-testid="tweet"]', { timeout: 10000 })
    .catch(() => null);

  if (!firstPost) {
    console.error(`No bookmarks found at ${landed}`);
    return [];
  }

  await waitForTopToSettle(page);

  const posts = await scrapePosts(page, options);
  console.error(`Scraped ${posts.length} bookmark(s)`);

  return posts;
}

/**
 * The bookmark list cuts a long post at "Show more"; the permalink copy is whole. Only
 * a post whose listed text reads as cut is opened again, so most bookmarks cost no
 * extra page load. A permalink that fails keeps the listed copy, and says so.
 */
export async function restoreFullText(page: Page, listed: TwitterPost[]): Promise<TwitterPost[]> {
  const restored: TwitterPost[] = [];
  for (const post of listed) {
    restored.push(await restoreOneFullText(page, post));
  }
  return restored;
}

async function restoreOneFullText(page: Page, listed: TwitterPost): Promise<TwitterPost> {
  if (!isListCutOff(listed.content)) return listed;
  try {
    const { focal } = await scrapePermalink(page, {
      url: listed.url,
      postId: listed.postId,
      thread: false,
    });
    return fuller(listed, focal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Kept the listed text of ${listed.url}: ${message}`);
    return listed;
  }
}
