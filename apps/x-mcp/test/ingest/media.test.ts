import { describe, expect, it } from "vitest";

import { attachmentName, fetchImage, planMedia } from "../../src/ingest/media";
import { post } from "./fixtures";

describe("attachmentName", () => {
  it("reads the extension from X's format parameter", () => {
    expect(attachmentName("h", "1", 1, "https://pbs.twimg.com/media/a?format=png&name=large")).toBe("x_h_1_1.png");
  });

  it("falls back to the path extension, then to jpg", () => {
    expect(attachmentName("h", "1", 2, "https://pbs.twimg.com/ext_tw_video_thumb/1/p.webp")).toBe("x_h_1_2.webp");
    expect(attachmentName("h", "1", 3, "https://pbs.twimg.com/media/a")).toBe("x_h_1_3.jpg");
  });

  it("never lets a strange extension through", () => {
    expect(attachmentName("h", "1", 1, "https://pbs.twimg.com/media/a?format=../../x")).toBe("x_h_1_1.jpg");
  });
});

describe("planMedia", () => {
  it("plans images and video posters, numbered per post, and ignores bare video sources", () => {
    const plan = planMedia(
      post({
        postId: "7",
        author: { userId: "Me", username: "Me", displayName: "Me" },
        media: [
          { type: "image", url: "https://pbs.twimg.com/media/a?format=jpg&name=large" },
          { type: "video", url: "blob:https://x.com/9", thumbnailUrl: "https://pbs.twimg.com/ext_tw_video_thumb/1/p.jpg" },
          { type: "video", url: "blob:https://x.com/10" },
        ],
      })
    );

    expect(plan).toEqual([
      { url: "https://pbs.twimg.com/media/a?format=jpg&name=large", fileName: "x_me_7_1.jpg", path: "SOURCES/attachments/x_me_7_1.jpg" },
      { url: "https://pbs.twimg.com/ext_tw_video_thumb/1/p.jpg", fileName: "x_me_7_2.jpg", path: "SOURCES/attachments/x_me_7_2.jpg" },
    ]);
  });

  it("plans nothing for a post with no media", () => {
    expect(planMedia(post())).toEqual([]);
  });
});

describe("fetchImage", () => {
  it("refuses a host that is not X's media CDN", async () => {
    await expect(fetchImage("https://evil.example/a.jpg", async () => new Response("x"))).rejects.toThrow(/not an X media host/);
  });

  it("refuses plain http", async () => {
    await expect(fetchImage("http://pbs.twimg.com/a.jpg", async () => new Response("x"))).rejects.toThrow(/not an X media host/);
  });

  it("returns the bytes of an image response", async () => {
    const bytes = await fetchImage(
      "https://pbs.twimg.com/media/a.jpg",
      async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } })
    );

    expect([...bytes]).toEqual([1, 2, 3]);
  });

  it("refuses a non-image or failed response", async () => {
    await expect(
      fetchImage("https://pbs.twimg.com/a.jpg", async () => new Response("<html>", { headers: { "content-type": "text/html" } }))
    ).rejects.toThrow(/not an image/);
    await expect(fetchImage("https://pbs.twimg.com/a.jpg", async () => new Response("", { status: 404 }))).rejects.toThrow(/404/);
  });

  it("refuses an oversized image", async () => {
    const big = new Uint8Array(16 * 1024 * 1024);
    await expect(
      fetchImage("https://pbs.twimg.com/a.jpg", async () => new Response(big, { headers: { "content-type": "image/png" } }))
    ).rejects.toThrow(/too large/);
  });
});
