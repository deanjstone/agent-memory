#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  TextContent,
} from "@modelcontextprotocol/sdk/types.js";
import { Readable, Writable } from "node:stream";
import { Page } from "playwright";
import { z } from "zod/v4";

import { getAuthenticatedPage } from "./behaviors/login";
import { restoreFullText, scrapeBookmarks } from "./scrapers/bookmarks-scraper";
import { toCommentsJson } from "./comment-json";
import { scrapeComments } from "./scrapers/comment-scraper";
import { scrapePosts } from "./scrapers/post-scraper";
import { scrapeProfile } from "./scrapers/profile-scraper";
import { scrapeTrendingTopics, SearchPresets, searchTwitter } from "./scrapers/search-scraper";
import { scrapeTimeline } from "./scrapers/timeline-scraper";
import { TwitterPost } from "./types";
import { toBookmarkJsonList } from "./bookmark-json";
import { runDefuddle } from "./ingest/expand";
import { resolveShortLink } from "./ingest/links";
import { fetchImage } from "./ingest/media";
import { resolveVaultPath, savePost } from "./save-post";
import { scrapePermalink } from "./scrapers/thread-scraper";
import { ALL_TOOLS, TOOL_INPUTS } from "./tools";

/** Preview shape used by the discovery tools, where full text is not wanted. */
function toPreviewJson(post: TwitterPost) {
  return {
    author: post.author.username,
    content: post.content.length > 100 ? `${post.content.substring(0, 100)}...` : post.content,
    likes: post.metrics.likesCount,
    retweets: post.metrics.retweetsCount,
    engagement: `${post.engagementRate.toFixed(2)}%`,
    url: post.url,
  };
}

function jsonContent(payload: unknown): { content: TextContent[] } {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] as TextContent[],
  };
}

/** Injection points. The defaults are the process's own stdio, the real browser and process.exit. */
export interface ArgusXMCPServerOptions {
  input?: Readable;
  output?: Writable;
  openSession?: typeof getAuthenticatedPage;
  exit?: (code: number) => void;
}

export class ArgusXMCPServer {
  private server: Server;
  private authenticatedPage: Page | null = null;
  private browserContextClose: (() => Promise<void>) | null = null;
  private shutdownRun: Promise<void> | null = null;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly openSession: typeof getAuthenticatedPage;
  private readonly exit: (code: number) => void;
  private removeSignalListeners: () => void = () => {};

  constructor(options: ArgusXMCPServerOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.openSession = options.openSession ?? getAuthenticatedPage;
    this.exit = options.exit ?? ((code) => process.exit(code));
    this.server = new Server(
      { name: "argus-x-mcp", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );

    this.setupHandlers();
  }

  private setupHandlers(): void {
    this.server.onerror = (error) => {
      console.error("[MCP Error]:", error);
    };

    this.setupToolHandlers();
  }

  /**
   * Stop when the client goes away. Ending stdin is how a disconnected ssh or a closed pipe
   * shows up, and SIGHUP is what a dropped terminal sends. The open browser keeps the event
   * loop alive, so nothing exits on its own: close it, then exit (x-mcp#29).
   */
  private listenForClientGone(): void {
    const onInputGone = () => {
      void this.shutdown("client disconnected");
    };
    const onHangup = () => {
      void this.shutdown("SIGHUP");
    };
    const onInterrupt = () => {
      void this.shutdown("SIGINT");
    };

    this.input.once("end", onInputGone);
    this.input.once("close", onInputGone);
    process.once("SIGHUP", onHangup);
    process.once("SIGINT", onInterrupt);
    this.removeSignalListeners = () => {
      process.off("SIGHUP", onHangup);
      process.off("SIGINT", onInterrupt);
    };
  }

  /** Runs once however many of its triggers fire: stdin can end and then close. */
  private shutdown(reason: string): Promise<void> {
    this.shutdownRun ??= this.closeAndExit(reason);
    return this.shutdownRun;
  }

  private async closeAndExit(reason: string): Promise<void> {
    console.error(`Shutting down server (${reason})...`);
    this.removeSignalListeners();
    try {
      if (this.browserContextClose) {
        await this.browserContextClose();
      }
    } catch (error) {
      console.error("[x-mcp] closing the browser failed:", error);
    }
    try {
      await this.server.close();
    } catch (error) {
      console.error("[x-mcp] closing the transport failed:", error);
    }
    this.exit(0);
  }

  private async ensureAuthenticated() {
    if (!this.authenticatedPage) {
      const { page, close } = await this.openSession();
      this.authenticatedPage = page;
      this.browserContextClose = close;
    }
    return this.authenticatedPage;
  }

  private setupToolHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: ALL_TOOLS,
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      console.error(`Tool called: ${name}`, args);

      try {
        switch (name) {
          case "scrape_bookmarks":
            return await this.handleScrapeBookmarks(args);
          case "scrape_posts":
            return await this.handleScrapePosts(args);
          case "scrape_profile":
            return await this.handleScrapeProfile(args);
          case "scrape_comments":
            return await this.handleScrapeComments(args);
          case "search_twitter":
            return await this.handleSearchTwitter(args);
          case "search_viral":
            return await this.handleSearchViral(args);
          case "scrape_timeline":
            return await this.handleScrapeTimeline(args);
          case "scrape_trending":
            return await this.handleScrapeTrending();
          case "save_post":
            return await this.handleSavePost(args);
          default:
            throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
        }
      } catch (error) {
        return this.handleError(error);
      }
    });
  }

  private parse<T extends z.ZodType>(schema: T, args: unknown): z.output<T> {
    const result = schema.safeParse(args);
    if (!result.success) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid parameters: ${result.error.message}`);
    }
    return result.data;
  }

  private async handleScrapeBookmarks(args: unknown) {
    const { maxPosts, scrollTimeout } = this.parse(TOOL_INPUTS.scrape_bookmarks, args);

    const page = await this.ensureAuthenticated();
    const listed = await scrapeBookmarks(page, { maxPosts, scrollTimeout });
    const bookmarks = await toBookmarkJsonList(await restoreFullText(page, listed), resolveShortLink);

    return jsonContent({
      count: bookmarks.length,
      bookmarks,
    });
  }

  private async handleScrapePosts(args: unknown) {
    const { maxPosts } = this.parse(TOOL_INPUTS.scrape_posts, args);

    const page = await this.ensureAuthenticated();
    const posts = await scrapePosts(page, { maxPosts });

    return jsonContent({ count: posts.length, posts: posts.map(toPreviewJson) });
  }

  private async handleScrapeProfile(args: unknown) {
    const { username, maxPosts } = this.parse(TOOL_INPUTS.scrape_profile, args);

    const page = await this.ensureAuthenticated();
    const profile = await scrapeProfile(page, username, { maxPosts });

    if (!profile) {
      throw new McpError(ErrorCode.InternalError, `Could not find profile for @${username}`);
    }

    return jsonContent({
      username: profile.username,
      displayName: profile.displayName,
      bio: profile.bio,
      followers: profile.followersCount,
      following: profile.followingCount,
      posts: profile.postsCount,
      verified: profile.isVerified,
      latestPosts: profile.latestPosts?.map(toPreviewJson),
    });
  }

  private async handleScrapeComments(args: unknown) {
    const { postUrl, maxComments } = this.parse(TOOL_INPUTS.scrape_comments, args);

    const page = await this.ensureAuthenticated();
    // scrapeComments reuses ScrapeOptions, where maxPosts caps the comments.
    const comments = await scrapeComments(page, postUrl, { maxPosts: maxComments });

    return jsonContent({
      totalComments: comments.length,
      comments: toCommentsJson(comments),
    });
  }

  private async handleSearchTwitter(args: unknown) {
    const { query, maxPosts } = this.parse(TOOL_INPUTS.search_twitter, args);

    const page = await this.ensureAuthenticated();
    const posts = await searchTwitter(page, { query }, { maxPosts });

    return jsonContent({ query, count: posts.length, posts: posts.map(toPreviewJson) });
  }

  private async handleSearchViral(args: unknown) {
    const { query, minLikes, maxPosts } = this.parse(TOOL_INPUTS.search_viral, args);

    const page = await this.ensureAuthenticated();
    const posts = await searchTwitter(page, SearchPresets.viral(query, minLikes), { maxPosts });

    return jsonContent({
      query,
      minLikes,
      count: posts.length,
      posts: posts.map(toPreviewJson),
    });
  }

  private async handleScrapeTimeline(args: unknown) {
    const { type, maxPosts } = this.parse(TOOL_INPUTS.scrape_timeline, args);

    const page = await this.ensureAuthenticated();
    const posts = await scrapeTimeline(page, type, { maxPosts });

    // Upstream divided by posts.length unconditionally, so an empty timeline
    // reported an avgEngagement of "NaN%".
    const avgEngagement =
      posts.length === 0
        ? 0
        : posts.reduce((sum, post) => sum + post.engagementRate, 0) / posts.length;

    return jsonContent({
      timeline: type,
      count: posts.length,
      avgEngagement: `${avgEngagement.toFixed(2)}%`,
      posts: posts.map(toPreviewJson),
    });
  }

  private async handleScrapeTrending() {
    const page = await this.ensureAuthenticated();
    const trends = await scrapeTrendingTopics(page);

    return jsonContent({ trendingTopics: trends });
  }

  /** The one tool that writes: a note into the local vault, never anything on X. */
  private async handleSavePost(args: unknown) {
    const { postUrl, thread } = this.parse(TOOL_INPUTS.save_post, args);

    const result = await savePost(
      { vault: resolveVaultPath(), postUrl, thread },
      {
        // Only reached for a post the vault does not hold, so a duplicate never opens a browser.
        readPermalink: async (request) => scrapePermalink(await this.ensureAuthenticated(), request),
        defuddle: runDefuddle,
        resolveLink: (url) => resolveShortLink(url),
        download: (url) => fetchImage(url),
        now: () => new Date(),
      }
    );

    return jsonContent(result);
  }

  private handleError(error: unknown) {
    if (error instanceof McpError) throw error;

    const message = error instanceof Error ? error.message : String(error);
    console.error("[x-mcp] tool failed:", message);

    return {
      content: [{ type: "text", text: `Error: ${message}` }] as TextContent[],
      isError: true,
    };
  }

  async start(): Promise<void> {
    const transport = new StdioServerTransport(this.input, this.output);
    await this.server.connect(transport);
    this.listenForClientGone();
    console.error("argus-x-mcp running on stdio");
  }
}

if (require.main === module) {
  const server = new ArgusXMCPServer();
  server.start().catch((error) => {
    console.error("Failed to start server:", error);
    process.exit(1);
  });
}
