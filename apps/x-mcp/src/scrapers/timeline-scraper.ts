import { Page } from "playwright";
import { TwitterPost, ScrapeOptions } from "../types";
import { waitForTwitterReady, dismissPopups } from "./utils";
import { scrapePosts } from "./post-scraper";

type TimelineType = 'for-you' | 'following';

/**
 * Scrape posts from timeline (For You or Following)
 */
export async function scrapeTimeline(
  page: Page,
  timelineType: TimelineType = 'for-you',
  options: ScrapeOptions = {}
): Promise<TwitterPost[]> {
  // Navigate to home
  await page.goto('https://x.com/home');
  await waitForTwitterReady(page);
  await dismissPopups(page);
  
  // Switch to the desired timeline tab
  await switchTimelineTab(page, timelineType);
  
  // Wait for timeline to load
  await page.waitForSelector('article[data-testid="tweet"]', { timeout: 10000 }).catch(() => {});
  
  console.error(`Scraping ${timelineType} timeline...`);
  
  // Scrape posts
  const posts = await scrapePosts(page, options);
  
  console.error(`Scraped ${posts.length} posts from ${timelineType} timeline`);
  
  return posts;
}

/**
 * Switch between timeline tabs
 */
async function switchTimelineTab(page: Page, timelineType: TimelineType) {
  const tabText = timelineType === 'for-you' ? 'For you' : 'Following';
  
  try {
    // Find and click the tab
    const tab = await page.$(`nav[role="navigation"] a[role="tab"]:has-text("${tabText}")`);
    if (tab) {
      await tab.click();
      await page.waitForTimeout(1000); // Wait for tab switch
    }
  } catch (error) {
    console.error(`Error switching to ${tabText} tab:`, error);
  }
}
