import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { publishToVault } from "../src/ingest/publish";
import {
  assertSaveWrites,
  parsePostUrl,
  resolveVaultPath,
  savePost,
  type SavePostDeps,
} from "../src/save-post";
import { post } from "./ingest/fixtures";

describe("parsePostUrl", () => {
  it.each([
    ["https://x.com/ExampleUser/status/9100000000000000001", "9100000000000000001", "ExampleUser"],
    ["https://twitter.com/ExampleUser/status/9100000000000000001?s=20&t=abc", "9100000000000000001", "ExampleUser"],
    ["https://www.x.com/ExampleUser/status/9100000000000000001/", "9100000000000000001", "ExampleUser"],
    ["https://mobile.twitter.com/ExampleUser/status/9100000000000000001/photo/1", "9100000000000000001", "ExampleUser"],
    ["https://x.com/i/web/status/9100000000000000001", "9100000000000000001", undefined],
    ["https://x.com/i/status/9100000000000000001", "9100000000000000001", undefined],
  ])("reads %s", (url, postId, handle) => {
    expect(parsePostUrl(url)).toMatchObject({ postId, handle });
  });

  it("builds a canonical x.com permalink", () => {
    expect(parsePostUrl("https://twitter.com/Some_One/status/12?s=1").url).toBe(
      "https://x.com/Some_One/status/12",
    );
    expect(parsePostUrl("https://x.com/i/web/status/12").url).toBe("https://x.com/i/status/12");
  });

  it.each([
    "https://example.com/a/status/12",
    "https://x.com.evil.example/a/status/12",
    "https://x.com/a",
    "https://x.com/a/status/abc",
    "https://x.com/home",
    "not a url",
    "javascript:alert(1)",
  ])("refuses %s", (url) => {
    expect(() => parsePostUrl(url)).toThrow(/post URL/i);
  });
});

describe("resolveVaultPath", () => {
  it("prefers X_MCP_VAULT, then CAIRN_VAULT_PATH, then ~/cairn, ignoring the old CONTEXT_VAULT_PATH", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "x-mcp-home-"));
    vi.stubEnv("HOME", home);
    try {
      expect(resolveVaultPath({ X_MCP_VAULT: "/a", CAIRN_VAULT_PATH: "/c", CONTEXT_VAULT_PATH: "/b" })).toBe("/a");
      expect(resolveVaultPath({ CAIRN_VAULT_PATH: "/c", CONTEXT_VAULT_PATH: "/b" })).toBe("/c");
      expect(resolveVaultPath({ CONTEXT_VAULT_PATH: "/b" })).toBe(path.join(home, "cairn"));
      expect(resolveVaultPath({})).toBe(path.join(home, "cairn"));
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("defaults to ~/cairn without needing it to exist yet", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "x-mcp-home-"));
    vi.stubEnv("HOME", home);
    try {
      expect(resolveVaultPath({})).toBe(path.join(home, "cairn"));
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("assertSaveWrites", () => {
  const ok = [
    { path: "00.INBOX/x_a_1.md", data: "x" },
    { path: "SOURCES/attachments/x_a_1_1.jpg", data: new Uint8Array(1) },
  ];

  it("accepts the ingest's own note and attachment paths", () => {
    expect(() => assertSaveWrites(ok)).not.toThrow();
  });

  it.each([
    "../escape.md",
    "/etc/passwd",
    "00.INBOX/../MEMORY/x_a_1.md",
    "MEMORY/reference_x_a.md",
    "00.INBOX/notes.md",
    "00.INBOX/x_a_1.txt",
    "SOURCES/x_a_1.md",
    "SOURCES/attachments/photo.jpg",
    "00.INBOX/sub/x_a_1.md",
  ])("refuses %s", (bad) => {
    expect(() => assertSaveWrites([{ path: bad, data: "x" }])).toThrow(/outside what save_post may write/);
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

let remote: string;
let vault: string;

beforeEach(async () => {
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "x-save-"));
  process.env.KB_GIT_LOCK = path.join(root, "kb-git.lock");
  remote = path.join(root, "remote.git");
  vault = path.join(root, "vault");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, vault);
  git(vault, "checkout", "-q", "-b", "main");
  await writeFile(path.join(vault, "README.md"), "vault\n");
  git(vault, "add", "-A");
  git(vault, "commit", "-q", "-m", "init");
  git(vault, "push", "-q", "-u", "origin", "main");
});

const focal = post({ postId: "100", url: "https://x.com/ExampleUser/status/100", content: "the focal post" });

function deps(overrides: Partial<SavePostDeps> = {}): SavePostDeps {
  return {
    readPermalink: vi.fn(async () => ({ focal, thread: [] })),
    defuddle: async () => null,
    resolveLink: async (url) => url,
    download: async () => new Uint8Array([1, 2, 3]),
    now: () => new Date("2026-11-01T08:00:00.000Z"),
    // The secret scan has its own tests (screen.test.ts); no gitleaks is needed to save a post here.
    publish: (vault, files, options) => publishToVault(vault, files, { ...options, screen: async () => [] }),
    ...overrides,
  };
}

describe("savePost", () => {
  it("writes the ingest's note into 00.INBOX and publishes it", async () => {
    const result = await savePost({ vault, postUrl: "https://twitter.com/ExampleUser/status/100?s=20", thread: true }, deps());

    expect(result).toMatchObject({ saved: true, postId: "100", handle: "ExampleUser", path: "00.INBOX/x_exampleuser_100.md" });
    const note = readFileSync(path.join(vault, "00.INBOX/x_exampleuser_100.md"), "utf8");
    expect(note).toContain('post_id: "100"');
    expect(note).toContain("the focal post");
    expect(git(remote, "log", "--format=%s", "-1", "main")).toBe("x-ingest: 1 X post into 00.INBOX");
  });

  it("reads the permalink once, with the canonical URL and the thread choice", async () => {
    const readPermalink = vi.fn(async () => ({ focal, thread: [] }));
    await savePost({ vault, postUrl: "https://twitter.com/ExampleUser/status/100?s=20", thread: false }, deps({ readPermalink }));

    expect(readPermalink).toHaveBeenCalledTimes(1);
    expect(readPermalink).toHaveBeenCalledWith({ url: "https://x.com/ExampleUser/status/100", postId: "100", thread: false });
  });

  it("includes the author's thread and downloads images under SOURCES/attachments", async () => {
    const withImage = post({
      postId: "100",
      url: "https://x.com/ExampleUser/status/100",
      media: [{ type: "image", url: "https://pbs.twimg.com/media/abc.jpg?format=jpg&name=large" }],
    });
    const part = post({ postId: "101", url: "https://x.com/ExampleUser/status/101", content: "part two of the thread" });
    const result = await savePost(
      { vault, postUrl: "https://x.com/ExampleUser/status/100", thread: true },
      deps({ readPermalink: async () => ({ focal: withImage, thread: [part] }) }),
    );

    expect(result.saved).toBe(true);
    expect(readFileSync(path.join(vault, "00.INBOX/x_exampleuser_100.md"), "utf8")).toContain("part two of the thread");
    const attachments = git(vault, "ls-files", "SOURCES/attachments");
    expect(attachments).toMatch(/^SOURCES\/attachments\/x_/);
  });

  it("skips a post the vault already holds, before reading X", async () => {
    await mkdir(path.join(vault, "SOURCES"), { recursive: true });
    await writeFile(path.join(vault, "SOURCES/old.md"), '---\ntype: source\npost_id: "100"\n---\n');
    const readPermalink = vi.fn(async () => ({ focal, thread: [] }));
    const publish = vi.fn(publishToVault);

    const result = await savePost({ vault, postUrl: "https://x.com/ExampleUser/status/100", thread: true }, deps({ readPermalink, publish }));

    expect(result).toMatchObject({ saved: false, postId: "100", reason: "already in the vault" });
    expect(readPermalink).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("dedupes an old clip that has only the source URL", async () => {
    await mkdir(path.join(vault, "SOURCES"), { recursive: true });
    await writeFile(path.join(vault, "SOURCES/old.md"), "---\ntype: source\nsource: https://twitter.com/ExampleUser/status/100\n---\n");
    const readPermalink = vi.fn(async () => ({ focal, thread: [] }));

    const result = await savePost({ vault, postUrl: "https://x.com/ExampleUser/status/100", thread: true }, deps({ readPermalink }));

    expect(result.saved).toBe(false);
    expect(readPermalink).not.toHaveBeenCalled();
  });

  it("writes nothing and publishes nothing when the permalink read fails", async () => {
    const publish = vi.fn(publishToVault);
    await expect(
      savePost(
        { vault, postUrl: "https://x.com/ExampleUser/status/100", thread: true },
        deps({ readPermalink: async () => { throw new Error("post 100 is not on its page"); }, publish }),
      ),
    ).rejects.toThrow(/not on its page/);

    expect(publish).not.toHaveBeenCalled();
    expect(existsSync(path.join(vault, "00.INBOX"))).toBe(false);
  });

  it("refuses to publish anything outside the note and attachment paths", async () => {
    const publish = vi.fn(publishToVault);
    const planned = [{ path: "MEMORY/reference_x_a.md", data: "x" }];

    await expect(
      savePost({ vault, postUrl: "https://x.com/ExampleUser/status/100", thread: true }, deps({ publish, planFiles: async () => ({ files: planned, written: [{ postId: "100", handle: "a", path: planned[0].path }], skipped: [], warnings: [] }) })),
    ).rejects.toThrow(/outside what save_post may write/);
    expect(publish).not.toHaveBeenCalled();
  });

  it("surfaces warnings from the plan and the reveal", async () => {
    const result = await savePost(
      { vault, postUrl: "https://x.com/ExampleUser/status/100", thread: true },
      deps({ publish: async () => ({ committed: true, revealWarning: "live vault is on another branch" }) }),
    );

    expect(result.warnings).toContain("live vault is on another branch");
  });
});
