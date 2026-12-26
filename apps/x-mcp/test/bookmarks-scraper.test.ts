import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Page } from "playwright";

import { scrapePosts } from "../src/scrapers/post-scraper";
import { stub } from "./stub";
import {
  BOOKMARKS_URL,
  BookmarksAuthError,
  BookmarksLandingError,
  scrapeBookmarks,
} from "../src/scrapers/bookmarks-scraper";

vi.mock("../src/scrapers/post-scraper", () => ({
  scrapePosts: vi.fn(async () => []),
}));

vi.mock("../src/scrapers/utils", () => ({
  waitForTwitterReady: vi.fn(async () => {}),
  dismissPopups: vi.fn(async () => {}),
}));

const scrapePostsMock = vi.mocked(scrapePosts);

/**
 * Minimal stand-in for a Playwright Page. Only the handful of members
 * `scrapeBookmarks` touches are implemented; everything else would be a real
 * browser's job and is out of scope for a unit test.
 */
function fakePage(opts: {
  url: string;
  hasPosts: boolean;
  /** Tab X shows selected on /i/history; omit for pages with no tab strip. */
  selectedTab?: "Bookmarks" | "Likes";
  /** What the first cards read as on each successive poll while the list loads. */
  topSnapshots?: string[][];
}) {
  const goto = vi.fn(async () => null);
  const tabClick = vi.fn(async () => {});
  const getByRole = vi.fn(() => ({
    first: () => ({
      getAttribute: async () => (opts.selectedTab === "Bookmarks" ? "true" : "false"),
      count: async () => (opts.selectedTab ? 1 : 0),
      click: tabClick,
    }),
  }));
  const waitForSelector = vi.fn(async () => {
    if (!opts.hasPosts) throw new Error("Timeout 10000ms exceeded");
    return {} as never;
  });
  // Each call to the top-of-list read returns the next snapshot; the last repeats.
  const snapshots = opts.topSnapshots ?? [["/a/status/1", "/b/status/2"]];
  let reads = 0;
  const readTop = vi.fn(async () => snapshots[Math.min(reads++, snapshots.length - 1)]);
  const waitForTimeout = vi.fn(async () => {});

  return {
    page: stub<Page>({
      goto,
      url: () => opts.url,
      waitForSelector,
      getByRole,
      $$eval: readTop,
      waitForTimeout,
    }),
    goto,
    waitForSelector,
    tabClick,
    readTop,
    waitForTimeout,
  };
}

describe("scrapeBookmarks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    scrapePostsMock.mockResolvedValue([]);
  });

  it("navigates to the bookmarks timeline", async () => {
    const { page, goto } = fakePage({ url: BOOKMARKS_URL, hasPosts: true });

    await scrapeBookmarks(page);

    expect(goto).toHaveBeenCalledWith("https://x.com/i/bookmarks");
  });

  it("throws BookmarksAuthError when X redirects to the login flow", async () => {
    const { page } = fakePage({
      url: "https://x.com/i/flow/login",
      hasPosts: false,
    });

    await expect(scrapeBookmarks(page)).rejects.toBeInstanceOf(BookmarksAuthError);
    // The redirect must be caught before any scraping is attempted, otherwise
    // an expired session reads as "you have no bookmarks".
    expect(scrapePostsMock).not.toHaveBeenCalled();
  });

  it("accepts the /i/history landing X now redirects bookmarks to", async () => {
    const { page } = fakePage({
      url: "https://x.com/i/history",
      hasPosts: true,
      selectedTab: "Bookmarks",
    });
    const post = { postId: "1", content: "hello" } as never;
    scrapePostsMock.mockResolvedValue([post]);

    await expect(scrapeBookmarks(page)).resolves.toEqual([post]);
  });

  it("does not click the tab when Bookmarks is already selected", async () => {
    const { page, tabClick } = fakePage({
      url: "https://x.com/i/history",
      hasPosts: true,
      selectedTab: "Bookmarks",
    });

    await scrapeBookmarks(page);

    expect(tabClick).not.toHaveBeenCalled();
  });

  it("switches to the Bookmarks tab when /i/history opens on Likes", async () => {
    const { page, tabClick } = fakePage({
      url: "https://x.com/i/history",
      hasPosts: true,
      selectedTab: "Likes",
    });

    await scrapeBookmarks(page);

    expect(tabClick).toHaveBeenCalledOnce();
    expect(scrapePostsMock).toHaveBeenCalled();
  });

  it.each([
    "https://x.com/login",
    "https://x.com/i/flow/login?redirect_after_login=%2Fi%2Fbookmarks",
    "https://x.com/i/jf/onboarding/web/start",
  ])("treats a redirect to %s as an auth failure", async (url) => {
    const { page } = fakePage({ url, hasPosts: false });

    await expect(scrapeBookmarks(page)).rejects.toBeInstanceOf(BookmarksAuthError);
    expect(scrapePostsMock).not.toHaveBeenCalled();
  });

  it("does not call an unexpected landing an auth failure", async () => {
    const { page } = fakePage({ url: "https://x.com/home", hasPosts: false });

    const error = await scrapeBookmarks(page).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BookmarksLandingError);
    expect(error).not.toBeInstanceOf(BookmarksAuthError);
    expect(String(error)).toMatch(/x\.com\/home/);
  });

  it("points the auth error at import-cookies, not a login command that does not exist", async () => {
    const { page } = fakePage({ url: "https://x.com/i/flow/login", hasPosts: false });

    const error = await scrapeBookmarks(page).catch((e: unknown) => e);

    expect(String(error)).toMatch(/import-cookies/);
    expect(String(error)).not.toMatch(/cli login/);
  });

  it("names the landed URL in the auth error so the cause is diagnosable", async () => {
    const { page } = fakePage({
      url: "https://x.com/i/flow/login",
      hasPosts: false,
    });

    await expect(scrapeBookmarks(page)).rejects.toThrow(/i\/flow\/login/);
  });

  it("returns [] without entering the scroll loop when there are no bookmarks", async () => {
    const { page } = fakePage({ url: BOOKMARKS_URL, hasPosts: false });

    await expect(scrapeBookmarks(page)).resolves.toEqual([]);
    // scrapePosts would scroll-poll for its full 30s scrollTimeout here.
    expect(scrapePostsMock).not.toHaveBeenCalled();
  });

  it("passes scrape options straight through to scrapePosts", async () => {
    const { page } = fakePage({ url: BOOKMARKS_URL, hasPosts: true });

    await scrapeBookmarks(page, { maxPosts: 42, scrollTimeout: 5000 });

    expect(scrapePostsMock).toHaveBeenCalledWith(page, {
      maxPosts: 42,
      scrollTimeout: 5000,
    });
  });

  it("waits for the first cards to stop changing before it scrapes", async () => {
    // X can paint a stale first card, then swap in the fresh list. Scraping the
    // first paint lists an old post first and misses the newest bookmark.
    const { page, readTop, waitForTimeout } = fakePage({
      url: "https://x.com/i/history",
      hasPosts: true,
      selectedTab: "Bookmarks",
      topSnapshots: [
        ["/author_a/status/9100000000000000008"],
        ["/author_b/status/9100000000000000007", "/author_c/status/9100000000000000009"],
        ["/author_b/status/9100000000000000007", "/author_c/status/9100000000000000009"],
      ],
    });
    scrapePostsMock.mockImplementation(async () => {
      expect(readTop).toHaveBeenCalledTimes(3);
      return [];
    });

    await scrapeBookmarks(page);

    expect(scrapePostsMock).toHaveBeenCalledOnce();
    expect(waitForTimeout).toHaveBeenCalledTimes(2);
  });

  it("stops waiting after a bound when the list never settles", async () => {
    const neverSettles = Array.from({ length: 50 }, (_, n) => [`/x/status/${n}`]);
    const { page, readTop } = fakePage({
      url: BOOKMARKS_URL,
      hasPosts: true,
      topSnapshots: neverSettles,
    });

    await scrapeBookmarks(page);

    expect(scrapePostsMock).toHaveBeenCalledOnce();
    expect(readTop.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it("returns whatever scrapePosts found", async () => {
    const { page } = fakePage({ url: BOOKMARKS_URL, hasPosts: true });
    const post = { postId: "1", content: "hello" } as never;
    scrapePostsMock.mockResolvedValue([post]);

    await expect(scrapeBookmarks(page)).resolves.toEqual([post]);
  });
});
