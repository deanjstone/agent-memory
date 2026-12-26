import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { publishToVault } from "../../src/ingest/publish";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
}

let remote: string;
let vault: string;
let other: string;

beforeEach(async () => {
  // publishToVault commits with whatever identity git finds; a CI runner has none.
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "x-publish-"));
  process.env.KB_GIT_LOCK = path.join(root, "kb-git.lock");
  remote = path.join(root, "remote.git");
  vault = path.join(root, "vault");
  other = path.join(root, "other");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, vault);
  git(vault, "checkout", "-q", "-b", "main");
  await writeFile(path.join(vault, "README.md"), "vault\n");
  git(vault, "add", "-A");
  git(vault, "commit", "-q", "-m", "init");
  git(vault, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", remote, other);
});

const files = [
  { path: "00.INBOX/x_a_1.md", data: "---\ntype: source\n---\nhello\n" },
  { path: "SOURCES/attachments/x_a_1_1.jpg", data: new Uint8Array([1, 2, 3]) },
];

// The secret scan is exercised in screen.test.ts; here it is stubbed so these tests run without gitleaks.
const noLeaks = async () => [];

describe("publishToVault", () => {
  it("pushes the files to origin/main in one commit, then reveals them in the live vault", async () => {
    const result = await publishToVault(vault, files, { screen: noLeaks, message: "x-ingest: 1 post" });

    expect(result.committed).toBe(true);
    expect(result.revealWarning).toBeUndefined();
    git(other, "pull", "-q", "--ff-only");
    expect(readFileSync(path.join(other, "00.INBOX/x_a_1.md"), "utf8")).toContain("hello");
    expect([...readFileSync(path.join(other, "SOURCES/attachments/x_a_1_1.jpg"))]).toEqual([1, 2, 3]);
    expect(git(remote, "log", "--format=%s", "-1", "main")).toBe("x-ingest: 1 post");
    expect(readFileSync(path.join(vault, "00.INBOX/x_a_1.md"), "utf8")).toContain("hello");
  });

  it("holds a post the secret scan flags and publishes the rest of the batch", async () => {
    const batch = [
      { path: "00.INBOX/x_a_1234567890123456789.md", data: "clean\n" },
      { path: "00.INBOX/x_b_9876543210987654321.md", data: "contains a hit\n" },
      { path: "SOURCES/attachments/x_b_9876543210987654321_1.png", data: new Uint8Array([9]) },
    ];
    const screen = async (_scratch: string, paths: string[]) => (paths.some((file) => file.includes("9876543210987654321")) ? ["cloudflare-id"] : []);

    const result = await publishToVault(vault, batch, { message: "x-ingest: 2 X posts into 00.INBOX", screen });

    expect(result.committed).toBe(true);
    expect(result.held).toEqual([{ postId: "9876543210987654321", rules: ["cloudflare-id"] }]);
    git(other, "pull", "-q", "--ff-only");
    expect(existsSync(path.join(other, "00.INBOX/x_a_1234567890123456789.md"))).toBe(true);
    expect(existsSync(path.join(other, "00.INBOX/x_b_9876543210987654321.md"))).toBe(false);
    expect(existsSync(path.join(other, "SOURCES/attachments/x_b_9876543210987654321_1.png"))).toBe(false);
    expect(existsSync(path.join(vault, "00.INBOX/x_b_9876543210987654321.md"))).toBe(false);
  });

  it("commits nothing and reports the hold when every post in the batch is flagged", async () => {
    const batch = [{ path: "00.INBOX/x_a_1234567890123456789.md", data: "flagged\n" }];
    const screen = async () => ["cloudflare-id"];

    const result = await publishToVault(vault, batch, { message: "x", screen });

    expect(result).toEqual({ committed: false, held: [{ postId: "1234567890123456789", rules: ["cloudflare-id"] }] });
    expect(git(remote, "log", "--format=%s", "-1", "main")).toBe("init");
  });

  it("never writes into the live tree before the push", async () => {
    const livePath = path.join(vault, "00.INBOX/x_a_1.md");
    git(vault, "remote", "set-url", "--push", "origin", "/nonexistent/remote.git");

    await expect(publishToVault(vault, files, { screen: noLeaks, message: "x" })).rejects.toThrow(/nothing was published/);
    expect(existsSync(livePath)).toBe(false);
    expect(git(vault, "status", "--porcelain")).toBe("");
  });

  it("leaves no scratch worktree behind", async () => {
    await publishToVault(vault, files, { screen: noLeaks, message: "x" });

    expect(git(vault, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("replays onto a commit another writer pushed first", async () => {
    await writeFile(path.join(other, "other.md"), "theirs\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "theirs");
    git(other, "push", "-q", "origin", "main");

    const result = await publishToVault(vault, files, { screen: noLeaks, message: "x-ingest" });

    expect(result.committed).toBe(true);
    expect(git(remote, "ls-tree", "-r", "--name-only", "main").split("\n")).toEqual(
      expect.arrayContaining(["other.md", "00.INBOX/x_a_1.md"])
    );
    expect(readFileSync(path.join(vault, "other.md"), "utf8")).toBe("theirs\n");
  });

  it("commits nothing when every file is already published byte for byte", async () => {
    await publishToVault(vault, files, { screen: noLeaks, message: "first" });
    const again = await publishToVault(vault, files, { screen: noLeaks, message: "second" });

    expect(again.committed).toBe(false);
    expect(git(remote, "log", "--format=%s", "-1", "main")).toBe("first");
  });

  it("reveals over a Syncthing copy that already holds the same bytes", async () => {
    await mkdirp(path.join(vault, "00.INBOX"));
    await writeFile(path.join(vault, "00.INBOX/x_a_1.md"), files[0].data as string);

    const result = await publishToVault(vault, files, { screen: noLeaks, message: "x" });

    expect(result.revealWarning).toBeUndefined();
    expect(git(vault, "rev-parse", "HEAD")).toBe(git(remote, "rev-parse", "main"));
  });

  it("warns instead of failing when the live vault is on another branch", async () => {
    git(vault, "checkout", "-q", "-b", "scratch");

    const result = await publishToVault(vault, files, { screen: noLeaks, message: "x" });

    expect(result.committed).toBe(true);
    expect(result.revealWarning).toMatch(/branch "scratch"/);
  });

  it("refuses a path that escapes the vault", async () => {
    await expect(publishToVault(vault, [{ path: "../evil.md", data: "x" }], { screen: noLeaks, message: "x" })).rejects.toThrow(/outside the vault/);
  });
});

// argus-config#1020 / context#417: an automation that pushes to a trunk repo runs the repo's
// local check on the commit first and does not push when it fails.
describe("publishToVault check gate", () => {
  const publishedMain = () => git(remote, "rev-parse", "main");

  async function addCheck(script: string): Promise<void> {
    await mkdirp(path.join(vault, "scripts"));
    await writeFile(path.join(vault, "scripts/check.sh"), script);
    git(vault, "add", "-A");
    git(vault, "commit", "-q", "-m", "add check");
    git(vault, "push", "-q", "origin", "main");
  }

  // A check that fails when the commit holds an ingest note named x_bad_*.
  const failsOnBadNote = `#!/usr/bin/env bash
if ls 00.INBOX/x_bad_*.md >/dev/null 2>&1; then
  echo "vault lint: 00.INBOX/x_bad_1.md: broken frontmatter" >&2
  echo "check: FAIL at vault lint"
  exit 1
fi
echo "check: pass $(git rev-parse --short HEAD)"
`;

  it("does not push when the check fails, and says why", async () => {
    await addCheck(failsOnBadNote);
    const before = publishedMain();

    await expect(
      publishToVault(vault, [{ path: "00.INBOX/x_bad_1.md", data: "not a note\n" }], { screen: noLeaks, message: "x-ingest: 1 X post into 00.INBOX" })
    ).rejects.toThrow(/check failed.*nothing was published[\s\S]*broken frontmatter[\s\S]*files broke it/);

    expect(publishedMain()).toBe(before);
    expect(existsSync(path.join(vault, "00.INBOX/x_bad_1.md"))).toBe(false);
    expect(git(vault, "status", "--porcelain")).toBe("");
    expect(git(vault, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("says main is already red when the check fails without the ingest files too", async () => {
    await addCheck("#!/usr/bin/env bash\necho 'vault lint: size-cap TOPICS/x.md'\nexit 1\n");
    const before = publishedMain();

    await expect(publishToVault(vault, files, { screen: noLeaks, message: "x" })).rejects.toThrow(/main is already red/);
    expect(publishedMain()).toBe(before);
    expect(git(vault, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("pushes when the check passes", async () => {
    await addCheck(failsOnBadNote);

    const result = await publishToVault(vault, files, { screen: noLeaks, message: "x-ingest: 1 X post into 00.INBOX" });

    expect(result.committed).toBe(true);
    expect(result.checkSkipped).toBeUndefined();
    expect(git(remote, "log", "--format=%s", "-1", "main")).toBe("x-ingest: 1 X post into 00.INBOX");
  });

  it("runs the check again on the rebased commit when another writer pushed first", async () => {
    // First run passes and, as a side effect, lands a competing commit that holds a bad note; the push
    // is then refused, the commit is replayed, and the second run must catch what the first could not.
    await addCheck(`#!/usr/bin/env bash
marker="$X_TEST_MARKER"
if [ ! -e "$marker" ]; then
  touch "$marker"
  git -C "$X_TEST_OTHER" pull -q --ff-only
  mkdir -p "$X_TEST_OTHER/00.INBOX"
  echo theirs > "$X_TEST_OTHER/00.INBOX/x_bad_1.md"
  git -C "$X_TEST_OTHER" add -A
  git -C "$X_TEST_OTHER" commit -q -m theirs
  git -C "$X_TEST_OTHER" push -q origin main
  exit 0
fi
if ls 00.INBOX/x_bad_*.md >/dev/null 2>&1; then echo "check: FAIL at vault lint"; exit 1; fi
exit 0
`);
    process.env.X_TEST_MARKER = path.join(path.dirname(remote), "ran-once");
    process.env.X_TEST_OTHER = other;
    const before = publishedMain();

    try {
      await expect(publishToVault(vault, files, { screen: noLeaks, message: "x-ingest" })).rejects.toThrow(/check failed/);
    } finally {
      delete process.env.X_TEST_MARKER;
      delete process.env.X_TEST_OTHER;
    }

    expect(git(remote, "ls-tree", "-r", "--name-only", "main")).not.toContain("00.INBOX/x_a_1.md");
    expect(publishedMain()).not.toBe(before);
    expect(git(remote, "log", "--format=%s", "-1", "main")).toBe("theirs");
  });

  it("skips the gate loudly when the vault has no scripts/check.sh", async () => {
    const result = await publishToVault(vault, files, { screen: noLeaks, message: "x" });

    expect(result.committed).toBe(true);
    expect(result.checkSkipped).toMatch(/scripts\/check\.sh/);
  });

  it("kills a check that outlives its timeout and does not push", async () => {
    await addCheck("#!/usr/bin/env bash\nsleep 30\n");
    const before = publishedMain();

    await expect(publishToVault(vault, files, { screen: noLeaks, message: "x", checkTimeoutMs: 300 })).rejects.toThrow(/timed out/);
    expect(publishedMain()).toBe(before);
  });
});

async function mkdirp(dir: string): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
}
