import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { planIngest } from "../../src/ingest/plan";
import { selectThread } from "../../src/ingest/thread";
import { post } from "./fixtures";

/**
 * A synthetic example shaped like a synthetic post page: the author's post,
 * another user's question, then the author answering that user.
 */
const dani = { userId: "example_author", username: "example_author", displayName: "Example Author" };
const asker = { userId: "asker", username: "asker", displayName: "Asker" };

const focal = post({
  postId: "9100000000000000003",
  url: "https://x.com/example_author/status/9100000000000000003",
  author: dani,
  timestamp: new Date("2026-11-01T02:26:18.000Z"),
  content:
    "A synthetic post about an example skill. It turns a sample input into a sample output.\n" +
    "Install it with one command:\n" +
    "npx example-cli@latest --skill demo\n" +
    "More at https://tools.example.com",
  links: ["https://t.co/AbCdEf123"],
  metrics: { likesCount: 310, retweetsCount: 41, quotesCount: 3, repliesCount: 12, impressionsCount: 20500, bookmarksCount: 0 },
});
const page = [
  focal,
  post({ postId: "9100000000000000004", author: asker, content: "Is this free to use?", timestamp: new Date("2026-11-01T03:10:00.000Z") }),
  post({
    postId: "9100000000000000005",
    author: dani,
    content: "Yes, it is free for anyone to use",
    links: ["https://t.co/AbCdEf123"],
    timestamp: new Date("2026-11-01T05:00:00.000Z"),
  }),
];

describe("a post with a thread example", () => {
  it("renders the note the owner asked for", async () => {
    const vault = await mkdtemp(path.join(os.tmpdir(), "x-example-"));
    const plan = await planIngest([focal], vault, {
      scrapeThread: vi.fn(async () => ({ focal, thread: selectThread(focal, page) })),
      defuddle: vi.fn(async () => null),
      resolveLink: vi.fn(async (url: string) => (url === "https://t.co/AbCdEf123" ? "https://tools.example.com/" : url)),
      download: vi.fn(async () => new Uint8Array()),
      now: () => new Date("2026-11-01T08:00:00.000Z"),
    });
    const note = String(plan.files[0].data);

    if (process.env.PRINT_NOTE) console.log(`\n${note}`);
    expect(note).toBe(`---
type: source
title: "Post by @example_author: A synthetic post about an example skill."
source: "https://x.com/example_author/status/9100000000000000003"
author:
  - "@example_author"
published: 2026-11-01T13:26:18+11:00
created: 2026-11-01
tags:
  - clippings
  - twitter
post_id: "9100000000000000003"
handle: example_author
platform: x
metrics:
  likes: 310
  reposts: 41
  quotes: 3
  replies: 12
  views: 20500
links:
  - "https://tools.example.com/"
---

**Example Author** @example_author · [2026-11-01](https://x.com/example_author/status/9100000000000000003)

A synthetic post about an example skill. It turns a sample input into a sample output.
Install it with one command:
\`\`\`sh
npx example-cli@latest --skill demo
\`\`\`
More at https://tools.example.com

## Links

- https://tools.example.com/
`);
  });
});
