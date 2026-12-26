import { Page } from "playwright";
import { TwitterComment, ScrapeOptions } from "../types";
import { 
  waitForTwitterReady, 
  scrollAndWait, 
  parseCount,
  extractUserFromElement,
  dismissPopups,
  extractMediaFromElement,
  isAdElement
} from "./utils";

/**
 * Scrape comments from a tweet
 */
export async function scrapeComments(
  page: Page,
  postUrl: string,
  options: ScrapeOptions = {}
): Promise<TwitterComment[]> {
  const {
    maxPosts: maxComments = 50,
    scrollTimeout = 30000,
    waitBetweenScrolls = 2000
  } = options;
  
  // Navigate to the tweet if not already there
  if (!page.url().includes(postUrl)) {
    await page.goto(postUrl);
    await waitForTwitterReady(page);
    await dismissPopups(page);
  }
  
  const comments: TwitterComment[] = [];
  const seenCommentIds = new Set<string>();
  const startTime = Date.now();
  
  // Wait for replies section to load
  await page.waitForSelector('section[role="region"]', { timeout: 10000 }).catch(() => {});
  
  while (comments.length < maxComments && (Date.now() - startTime) < scrollTimeout) {
    // Get all reply articles
    const replyElements = await page.$$('article[data-testid="tweet"]');
    
    // Skip the first one as it's usually the main tweet
    for (let i = 1; i < replyElements.length; i++) {
      if (comments.length >= maxComments) break;

      const element = replyElements[i];
      try {
        if (await element.evaluate(isAfterRecommendedHeading)) {
          continue;
        }
        if (await isAdElement(element)) {
          console.error('Skipping ad comment');
          continue;
        }
        
        const comment = await extractCommentFromElement(element, page);
        
        if (comment && !seenCommentIds.has(comment.commentId)) {
          seenCommentIds.add(comment.commentId);
          comments.push(comment);
          console.error(`Scraped comment ${comments.length}/${maxComments}`);
        }
      } catch (error) {
        console.error('Error extracting comment:', error);
      }
    }
    
    // Scroll to load more comments
    if (comments.length < maxComments) {
      await scrollAndWait(page, waitBetweenScrolls);
    }
  }
  
  return comments;
}

/**
 * True when the article sits after X's "Discover more" heading. X lists
 * recommended posts below a thread's replies, under that heading, and they are
 * not replies to the post. Runs inside the page, so it must not close over
 * anything from this module.
 */
function isAfterRecommendedHeading(article: Element): boolean {
  const recommendedHeading = /^(discover more|more posts|you might like)$/i;
  const headings = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"]'));
  const boundary = headings.find((heading) => recommendedHeading.test((heading.textContent ?? "").trim()));
  return boundary !== undefined && (boundary.compareDocumentPosition(article) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/**
 * Extract comment data from element
 */
async function extractCommentFromElement(element: any, _page: Page): Promise<TwitterComment | null> {
  try {
    // Extract comment URL and ID
    const commentLink = await element.$('a[href*="/status/"]');
    if (!commentLink) return null;
    
    const href = await commentLink.getAttribute('href');
    if (!href) return null;
    
    const commentIdMatch = href.match(/\/status\/(\d+)/);
    if (!commentIdMatch) return null;
    
    const commentId = commentIdMatch[1];
    const commentUrl = `https://twitter.com${href}`;
    
    // Extract author
    const author = await extractUserFromElement(element);
    
    // Extract content
    const contentElement = await element.$('[data-testid="tweetText"]');
    const content = contentElement ? await contentElement.textContent() : '';
    
    // Extract timestamp
    const timeElement = await element.$('time');
    const dateTime = await timeElement?.getAttribute('datetime');
    const timestamp = dateTime ? new Date(dateTime) : new Date();
    
    // Extract media if any
    const media = await extractMediaFromElement(element);
    
    // Extract metrics
    const likeButton = await element.$('[data-testid="like"]');
    const likeText = await likeButton?.textContent() || '0';
    const likesCount = parseCount(likeText);
    
    const replyButton = await element.$('[data-testid="reply"]');
    const replyText = await replyButton?.textContent() || '0';
    const repliesCount = parseCount(replyText);
    
    // Check if this is a reply to another comment and extract parent URL if available
    let parentCommentId: string | undefined;
    let parentCommentUrl: string | undefined;
    
    // Look for "Replying to" section which contains parent tweet info
    const replyingToLinks = await element.$$('a[href*="/status/"]');
    for (const link of replyingToLinks) {
      const linkHref = await link.getAttribute('href');
      if (linkHref && linkHref !== href) {
        const parentMatch = linkHref.match(/\/status\/(\d+)/);
        if (parentMatch) {
          parentCommentId = parentMatch[1];
          parentCommentUrl = `https://twitter.com${linkHref}`;
          break;
        }
      }
    }
    
    return {
      commentId,
      commentUrl,
      author,
      content,
      timestamp,
      likesCount,
      repliesCount,
      parentCommentId,
      parentCommentUrl,
      media: media.length > 0 ? media : undefined
    };
  } catch (error) {
    console.error('Error in extractCommentFromElement:', error);
    return null;
  }
}
 