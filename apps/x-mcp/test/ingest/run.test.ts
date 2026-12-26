import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { formatReport, runIngest } from "../../src/ingest/run";
import type { IngestDeps } from "../../src/ingest/plan";
import { post } from "./fixtures";

const deps: IngestDeps = {
  scrapeThread: async () => ({ thread: [] }),
  defuddle: async () => null,
  resolveLink: async (url) => url,
  download: async () => new Uint8Array([1]),
  now: () => new Date("2026-11-01T08:00:00.000Z"),
};

async function vault(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "x-run-"));
}

describe("runIngest", () => {
  it("publishes the planned files with a message that counts the posts", async () => {
    const publish = vi.fn(async (_vault: string, _files: unknown[], _options: { message: string }) => ({ committed: true }));
    const report = await runIngest({ vault: await vault(), posts: [post()], deps, dryRun: false, publish });

    expect(publish).toHaveBeenCalledTimes(1);
    const [, files, options] = publish.mock.calls[0];
    expect(files).toHaveLength(1);
    expect(options.message).toBe("x-ingest: 1 X post into 00.INBOX");
    expect(report.published).toBe(true);
  });

  it("publishes nothing in a dry run", async () => {
    const publish = vi.fn(async () => ({ committed: true }));
    const report = await runIngest({ vault: await vault(), posts: [post()], deps, dryRun: true, publish });

    expect(publish).not.toHaveBeenCalled();
    expect(report.published).toBe(false);
    expect(report.plan.files).toHaveLength(1);
  });

  it("publishes nothing when every post is already in the vault", async () => {
    const publish = vi.fn(async () => ({ committed: true }));
    const known = await vault();
    await mkdir(path.join(known, "SOURCES"), { recursive: true });
    await writeFile(path.join(known, "SOURCES/old.md"), `---\ntype: source\npost_id: "${post().postId}"\n---\n`);
    const report = await runIngest({ vault: known, posts: [post()], deps, dryRun: false, publish });

    expect(report.plan.files).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
    expect(report.published).toBe(false);
  });
});

describe("formatReport", () => {
  it("lists what would be written, what was skipped and any warnings", async () => {
    const report = await runIngest({
      vault: await vault(),
      posts: [post(), post({ postId: "" })],
      deps,
      dryRun: true,
      publish: async () => ({ committed: true }),
    });
    const text = formatReport(report, true);

    expect(text).toContain("Would write 1 file(s)");
    expect(text).toContain("00.INBOX/x_exampleuser_9100000000000000001.md");
    expect(text).toContain("skipped");
  });

  it("prints each note's content with --show", async () => {
    const report = await runIngest({
      vault: await vault(),
      posts: [post()],
      deps,
      dryRun: true,
      publish: async () => ({ committed: true }),
    });

    expect(formatReport(report, true, { show: true })).toContain("type: source");
    expect(formatReport(report, true)).not.toContain("type: source");
  });

  it("names each held post and its rule, and says the post was not published", async () => {
    const report = await runIngest({
      vault: await vault(),
      posts: [post()],
      deps,
      dryRun: false,
      publish: async () => ({ committed: false, held: [{ postId: "9100000000000000001", rules: ["cloudflare-id"] }] }),
    });

    const text = formatReport(report, false);

    expect(text).toContain("held 9100000000000000001: cloudflare-id; not published");
  });
});
