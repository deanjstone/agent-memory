import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";

/**
 * The complete tool surface of this server.
 *
 * Every entry except `save_post` is an observation of X; none of them write to it.
 * `save_post` writes a note into the local cairn vault (src/save-post.ts) and
 * touches X only to read the post's page. It is the only tool that writes at all,
 * and `LOCAL_WRITE_TOOLS` below names it so the contract tests can pin that. Upstream
 * (Barresider/x-mcp) also shipped `tweet`, `thread`, `reply_to_post`,
 * `quote_tweet`, `like_post`, `unlike_post`, `retweet_post`, `unretweet_post`,
 * `bookmark_post`, `unbookmark_post` and four comment-mutation tools. Those are
 * deliberately not vendored — the agent account is a read-only extraction
 * source, and a scraper that cannot post is a scraper that cannot post on your
 * behalf by accident. `test/tools.test.ts` fails if a write verb reappears here.
 *
 * Kept as data in its own module so that contract can be asserted without
 * importing the server, which loads Playwright at module scope.
 *
 * Each tool's input is defined once, as the Zod schema the server parses with.
 * The JSON Schema advertised by `tools/list` is derived from it, so the bounds
 * and defaults a client is told about are the ones that are enforced —
 * `test/tool-schemas.test.ts` checks that by probing each bound.
 */
export const TOOL_INPUTS = {
  scrape_bookmarks: z.object({
    maxPosts: z
      .number()
      .min(1)
      .max(500)
      .default(50)
      .describe("Maximum number of bookmarks to return, newest-bookmarked first"),
    scrollTimeout: z
      .number()
      .min(1000)
      .max(600_000)
      .default(120_000)
      .describe("Stop scrolling for more bookmarks after this many milliseconds"),
  }),
  scrape_posts: z.object({
    maxPosts: z.number().min(1).max(100).default(10).describe("Maximum number of posts to scrape"),
  }),
  scrape_profile: z.object({
    username: z.string().describe("Username to scrape (without @)"),
    maxPosts: z
      .number()
      .min(1)
      .max(50)
      .default(5)
      .describe("Maximum number of posts to include"),
  }),
  scrape_comments: z.object({
    postUrl: z.string().url().describe("URL of the post"),
    maxComments: z
      .number()
      .min(1)
      .max(100)
      .default(20)
      .describe("Maximum number of comments to scrape"),
  }),
  scrape_timeline: z.object({
    type: z.enum(["for-you", "following"]).default("for-you").describe("Timeline to scrape"),
    maxPosts: z.number().min(1).max(100).default(10).describe("Maximum number of posts to scrape"),
  }),
  scrape_trending: z.object({}),
  save_post: z.object({
    postUrl: z
      .string()
      .url()
      .describe("URL of the post to save, e.g. https://x.com/<handle>/status/<id> (as returned by search or profile tools)"),
    thread: z
      .boolean()
      .default(true)
      .describe("Also save the author's own later posts within 24 hours as the post's thread"),
  }),
  search_twitter: z.object({
    query: z.string().describe("Search query"),
    maxPosts: z.number().min(1).max(100).default(10).describe("Maximum number of posts to return"),
  }),
  search_viral: z.object({
    query: z.string().describe("Search query"),
    minLikes: z.number().min(100).default(1000).describe("Minimum likes to count as viral"),
    maxPosts: z.number().min(1).max(100).default(10).describe("Maximum number of posts to return"),
  }),
};

export type ToolName = keyof typeof TOOL_INPUTS;

const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  scrape_bookmarks:
    "Read the signed-in account's own bookmarks, newest-bookmarked first. " +
    "Returns full post text (not truncated) plus author, timestamp, media and metrics.",
  scrape_posts: "Scrape posts from the page the browser is currently on",
  scrape_profile: "Get a user's profile data and recent posts",
  scrape_comments: "Extract comments and replies from a specific post",
  scrape_timeline: "Scrape posts from the For You or Following timeline",
  scrape_trending: "Get current trending topics and hashtags",
  save_post:
    "Save one post into the cairn vault as an X source note (00.INBOX/x_<handle>_<post_id>.md), " +
    "the same shape the daily bookmark ingest writes: full text, the author's thread, the linked article " +
    "when the post is thin, and images. Skips a post the vault already holds. " +
    "Writes only the local vault and never writes to X (no post, like, bookmark or follow).",
  search_twitter: "Search X for posts matching a query",
  search_viral: "Search X for high-engagement posts matching a query",
};

const LOCAL_WRITE_TOOL_NAMES: ToolName[] = ["save_post"];

// `io: "input"` describes what a caller may send: a field with a default is
// optional and advertises that default, rather than appearing as required.
function advertise(names: ToolName[]): Tool[] {
  return names.map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: z.toJSONSchema(TOOL_INPUTS[name], { io: "input" }) as Tool["inputSchema"],
  }));
}

const allNames = Object.keys(TOOL_INPUTS) as ToolName[];

/** Observations of X: nothing here writes anywhere. */
export const READ_ONLY_TOOLS: Tool[] = advertise(allNames.filter((name) => !LOCAL_WRITE_TOOL_NAMES.includes(name)));

/** Tools that write the local vault. X is never written to. */
export const LOCAL_WRITE_TOOLS: Tool[] = advertise(LOCAL_WRITE_TOOL_NAMES);

/** What `tools/list` returns. */
export const ALL_TOOLS: Tool[] = [...READ_ONLY_TOOLS, ...LOCAL_WRITE_TOOLS];
