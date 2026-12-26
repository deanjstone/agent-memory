import type { TwitterPost } from "../../src/types";

export function post(overrides: Partial<TwitterPost> = {}): TwitterPost {
  return {
    postId: "9100000000000000001",
    url: "https://x.com/ExampleUser/status/9100000000000000001",
    content: "Synthetic post text for the example bookmark.",
    timestamp: new Date("2026-04-18T18:32:00.000Z"),
    author: { userId: "ExampleUser", username: "ExampleUser", displayName: "Example User" },
    media: [],
    metrics: {
      likesCount: 120,
      retweetsCount: 14,
      quotesCount: 2,
      repliesCount: 5,
      impressionsCount: 9000,
      bookmarksCount: 77,
    },
    engagementRate: 1.5,
    links: [],
    ...overrides,
  };
}
