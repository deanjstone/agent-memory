import { describe, expect, it } from "vitest";

import { selectThread } from "../../src/ingest/thread";
import { post } from "./fixtures";

const other = { userId: "other", username: "other", displayName: "Other" };

describe("selectThread", () => {
  const focal = post({ postId: "100" });

  it("keeps the author's self-reply chain in page order", () => {
    const thread = selectThread(focal, [focal, post({ postId: "101", content: "one" }), post({ postId: "103", content: "three" })]);

    expect(thread.map((p) => p.postId)).toEqual(["101", "103"]);
  });

  it("stops at the first post by someone else: the author's later replies to other people are not the thread", () => {
    const thread = selectThread(focal, [
      focal,
      post({ postId: "101", content: "part two" }),
      post({ postId: "102", author: other, content: "How do I install it?" }),
      post({ postId: "103", content: "Go for it! It is MIT licensed" }),
    ]);

    expect(thread.map((p) => p.postId)).toEqual(["101"]);
  });

  it("has no thread when another user's reply comes straight after the post", () => {
    const thread = selectThread(focal, [focal, post({ postId: "101", author: other }), post({ postId: "102" })]);

    expect(thread).toEqual([]);
  });

  it("ignores everything above the post on its page", () => {
    const thread = selectThread(focal, [post({ postId: "99" }), post({ postId: "98", author: other }), focal, post({ postId: "101" })]);

    expect(thread.map((p) => p.postId)).toEqual(["101"]);
  });

  it("has no thread when the post is not on its page, since no chain can be traced", () => {
    expect(selectThread(focal, [post({ postId: "101" })])).toEqual([]);
  });

  it("stops where a part does not come after the previous one", () => {
    const thread = selectThread(focal, [focal, post({ postId: "102" }), post({ postId: "101" })]);

    expect(thread.map((p) => p.postId)).toEqual(["102"]);
  });

  it("compares ids as numbers, not strings", () => {
    const thread = selectThread(post({ postId: "9" }), [post({ postId: "9" }), post({ postId: "10" })]);

    expect(thread.map((p) => p.postId)).toEqual(["10"]);
  });

  it("matches the author case-insensitively and counts each post once", () => {
    const thread = selectThread(focal, [
      focal,
      post({ postId: "101", author: { userId: "x", username: "exampleuser", displayName: "R" } }),
      post({ postId: "101" }),
    ]);

    expect(thread).toHaveLength(1);
  });

  it("drops the author's posts from more than a day later, which are not the thread", () => {
    const sameDay = post({ postId: "101", timestamp: new Date("2026-04-19T18:00:00.000Z") });
    const later = post({ postId: "102", timestamp: new Date("2026-04-20T18:32:00.000Z") });

    expect(selectThread(focal, [focal, sameDay, later]).map((p) => p.postId)).toEqual(["101"]);
  });

  it("caps a runaway thread", () => {
    const many = Array.from({ length: 80 }, (_, i) => post({ postId: String(200 + i) }));

    expect(selectThread(focal, [focal, ...many])).toHaveLength(25);
  });
});
