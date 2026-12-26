import { describe, expect, it } from "vitest";

import { ALL_TOOLS, LOCAL_WRITE_TOOLS, READ_ONLY_TOOLS } from "../src/tools";

/**
 * The point of vendoring this package rather than running upstream is that the
 * agent account is a read-only extraction source. These tests are the guard on
 * that: if a future re-vendor drags upstream's mutation tools back in, they
 * fail here rather than silently handing the agent the ability to post.
 */
describe("READ_ONLY_TOOLS", () => {
  const names = READ_ONLY_TOOLS.map((tool) => tool.name);

  it("exposes exactly the expected read-only surface", () => {
    expect(names.slice().sort()).toEqual([
      "scrape_bookmarks",
      "scrape_comments",
      "scrape_posts",
      "scrape_profile",
      "scrape_timeline",
      "scrape_trending",
      "search_twitter",
      "search_viral",
    ]);
  });

  it("registers none of upstream's mutation tools", () => {
    const upstreamWriteTools = [
      "tweet",
      "thread",
      "reply_to_post",
      "quote_tweet",
      "like_post",
      "unlike_post",
      "retweet_post",
      "unretweet_post",
      "bookmark_post",
      "unbookmark_post",
      "like_comment_by_id",
      "unlike_comment_by_id",
      "reply_to_comment_by_id",
      "replace_comment_by_id",
    ];

    expect(names.filter((name) => upstreamWriteTools.includes(name))).toEqual([]);
  });

  it("names no tool with a write verb", () => {
    // Catches a mutation tool arriving under a name we did not anticipate.
    // `unbookmark`/`bookmark_post` are covered by the prefix and suffix rules;
    // `scrape_bookmarks` is a read and must not trip this.
    const writeVerb = /^(tweet|thread|post|reply|quote|like|unlike|retweet|unretweet|bookmark|unbookmark|delete|follow|unfollow|send|upload|replace)(_|$)/;

    expect(names.filter((name) => writeVerb.test(name))).toEqual([]);
  });

  it("gives every tool a description and an object input schema", () => {
    for (const tool of READ_ONLY_TOOLS) {
      expect(tool.description, `${tool.name} has no description`).toBeTruthy();
      expect(tool.inputSchema.type, `${tool.name} has a non-object schema`).toBe("object");
    }
  });

  it("has no duplicate tool names", () => {
    expect(new Set(names).size).toBe(names.length);
  });
});

/**
 * `save_post` is the one tool that writes. It writes the local vault and never
 * X, and these tests are what keep that true: the tool list is the read-only
 * surface plus exactly that one tool.
 */
describe("LOCAL_WRITE_TOOLS", () => {
  it("is exactly save_post", () => {
    expect(LOCAL_WRITE_TOOLS.map((tool) => tool.name)).toEqual(["save_post"]);
  });

  it("is listed after the read-only tools, and nothing else is listed", () => {
    expect(ALL_TOOLS).toEqual([...READ_ONLY_TOOLS, ...LOCAL_WRITE_TOOLS]);
    expect(READ_ONLY_TOOLS.map((tool) => tool.name)).not.toContain("save_post");
  });

  it("says in its description that it writes the vault and not X", () => {
    const description = LOCAL_WRITE_TOOLS[0].description ?? "";
    expect(description).toMatch(/vault/i);
    expect(description).toMatch(/never (writes|posts|changes)[^.]*X|does not (write|post)[^.]*X/i);
  });

  it("takes a post URL and an optional thread flag, nothing that names a vault path", () => {
    const schema = LOCAL_WRITE_TOOLS[0].inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties).sort()).toEqual(["postUrl", "thread"]);
    expect(schema.required).toEqual(["postUrl"]);
  });
});
