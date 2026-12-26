import { describe, expect, it } from "vitest";

import { toCommentsJson } from "../src/comment-json";
import type { TwitterComment } from "../src/types";

function comment(index: number, overrides: Partial<TwitterComment> = {}): TwitterComment {
  return {
    commentId: `20454201554343${String(index).padStart(4, "0")}`,
    commentUrl: `https://twitter.com/replier${index}/status/20454201554343${String(index).padStart(4, "0")}`,
    author: { userId: `replier${index}`, username: `replier${index}`, displayName: `Replier ${index}` },
    content: `reply ${index}`,
    timestamp: new Date(`2026-12-01T0${index % 10}:00:00.000Z`),
    likesCount: index,
    repliesCount: 0,
    ...overrides,
  };
}

describe("toCommentsJson", () => {
  it("returns every scraped comment, not only the most-liked few", () => {
    const scraped = Array.from({ length: 12 }, (_value, index) => comment(index + 1));

    const json = toCommentsJson(scraped);

    expect(json).toHaveLength(12);
    expect(json.map((item) => item.content)).toEqual(scraped.map((item) => item.content));
  });

  it("keeps the scraped page order rather than sorting by engagement", () => {
    const scraped = [comment(1, { likesCount: 1 }), comment(2, { likesCount: 900 }), comment(3, { likesCount: 5 })];

    expect(toCommentsJson(scraped).map((item) => item.postId)).toEqual(scraped.map((item) => item.commentId));
  });

  it("gives each comment its id, url, creation time, author, content and metrics", () => {
    const [json] = toCommentsJson([
      comment(4, {
        commentId: "9100000000000000002",
        commentUrl: "https://twitter.com/replier4/status/9100000000000000002",
        timestamp: new Date("2026-12-01T04:30:00.000Z"),
        likesCount: 7,
        repliesCount: 2,
      }),
    ]);

    expect(json).toEqual({
      postId: "9100000000000000002",
      url: "https://twitter.com/replier4/status/9100000000000000002",
      createdAt: "2026-12-01T04:30:00.000Z",
      author: { username: "replier4", name: "Replier 4" },
      content: "reply 4",
      metrics: { likesCount: 7, repliesCount: 2 },
    });
  });

  it("returns an empty list when nothing was scraped", () => {
    expect(toCommentsJson([])).toEqual([]);
  });
});
