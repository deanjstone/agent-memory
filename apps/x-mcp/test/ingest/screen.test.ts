import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  gitleaksScanner,
  groupByPost,
  postIdOf,
  screenPosts,
  type LeakScanner,
} from "../../src/ingest/screen";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv }).trim();
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false
  );
}

describe("postIdOf", () => {
  it("reads the post id from a note name", () => {
    expect(postIdOf("00.INBOX/x_example_author_9100000000000000010.md")).toBe("9100000000000000010");
  });

  it("reads the post id from an attachment name, dropping the index", () => {
    expect(postIdOf("SOURCES/attachments/x_example_author_9100000000000000010_2.jpg")).toBe("9100000000000000010");
  });

  it("returns undefined for a name that is not a post file", () => {
    expect(postIdOf("00.INBOX/README.md")).toBeUndefined();
  });
});

describe("groupByPost", () => {
  it("keeps a note and its attachments together", () => {
    const groups = groupByPost([
      { path: "00.INBOX/x_a_1234567890123456789.md", data: "n" },
      { path: "SOURCES/attachments/x_a_1234567890123456789_1.png", data: new Uint8Array([1]) },
      { path: "00.INBOX/x_b_9876543210987654321.md", data: "m" },
    ]);

    expect([...groups.keys()]).toEqual(["1234567890123456789", "9876543210987654321"]);
    expect(groups.get("1234567890123456789")?.map((file) => file.path)).toEqual([
      "00.INBOX/x_a_1234567890123456789.md",
      "SOURCES/attachments/x_a_1234567890123456789_1.png",
    ]);
  });
});

describe("screenPosts", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "x-screen-"));
  });

  it("returns only the flagged post's paths, and leaves the clean post to be committed", async () => {
    const files = [
      { path: "00.INBOX/x_a_1234567890123456789.md", data: "clean post\n" },
      { path: "00.INBOX/x_b_9876543210987654321.md", data: "flagged post\n" },
      { path: "SOURCES/attachments/x_b_9876543210987654321_1.png", data: new Uint8Array([1]) },
    ];
    const scan: LeakScanner = async (_scratch, paths) =>
      paths.some((file) => file.includes("9876543210987654321")) ? ["cloudflare-id"] : [];

    for (const file of files) {
      await mkdir(path.dirname(path.join(scratch, file.path)), { recursive: true });
      await writeFile(path.join(scratch, file.path), file.data);
    }

    const { held, heldPaths } = await screenPosts(scratch, files, scan);

    expect(held).toEqual([{ postId: "9876543210987654321", rules: ["cloudflare-id"] }]);
    expect(heldPaths).toEqual(["00.INBOX/x_b_9876543210987654321.md", "SOURCES/attachments/x_b_9876543210987654321_1.png"]);
  });

  it("holds nothing when every post is clean", async () => {
    const { held, heldPaths } = await screenPosts(scratch, [], async () => []);
    expect(held).toEqual([]);
    expect(heldPaths).toEqual([]);
  });
});

describe("gitleaksScanner", () => {
  let root: string;
  let bin: string;
  let scratch: string;
  const originalPath = process.env.PATH;
  const secret = "SECRET-VALUE-fixture-only";

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "x-gitleaks-"));
    bin = path.join(root, "bin");
    scratch = path.join(root, "scratch");
    git(root, "init", "-q", "-b", "main", scratch);
    git(scratch, "commit", "-q", "--allow-empty", "-m", "init");
    await writeFile(path.join(scratch, "config.toml"), "title = 'test'\n");
    await writeFile(path.join(scratch, "a.md"), "clean\n");
    await writeFile(path.join(scratch, "b.md"), `flagged ${secret}\n`);
    const fakeGitleaks = path.join(root, "fake-gitleaks.sh");
    await writeFile(
      fakeGitleaks,
      [
        "#!/usr/bin/env bash",
        "set -eu",
        "if git diff --cached -U0 | grep -q SECRET-VALUE; then",
        "  printf '%s' '[{\"RuleID\":\"cloudflare-id\",\"Match\":\"REDACTED\",\"Secret\":\"REDACTED\"}]'",
        "  exit 1",
        "fi",
        "exit 0",
      ].join("\n")
    );
    await chmod(fakeGitleaks, 0o755);
    await mkdir(bin);
    await symlink(fakeGitleaks, path.join(bin, "gitleaks"));
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
  });

  it("returns the rule ids of a leak, read from the JSON report on stdout, without the matched text", async () => {
    const rules = await gitleaksScanner(path.join(scratch, "config.toml"))(scratch, ["b.md"]);
    expect(rules).toEqual(["cloudflare-id"]);
    expect(JSON.stringify(rules)).not.toContain("SECRET-VALUE");
  });

  it("returns no rules for a clean file", async () => {
    expect(await gitleaksScanner(path.join(scratch, "config.toml"))(scratch, ["a.md"])).toEqual([]);
  });

  it("unstages what it scanned, so the next commit sees only what it adds", async () => {
    await gitleaksScanner(path.join(scratch, "config.toml"))(scratch, ["a.md", "b.md"]);
    expect(git(scratch, "diff", "--cached", "--name-only")).toBe("");
  });

  it("fails closed when the scanner itself errors", async () => {
    await writeFile(path.join(bin, "gitleaks"), "#!/usr/bin/env bash\nexit 2\n");
    await chmod(path.join(bin, "gitleaks"), 0o755);
    await expect(gitleaksScanner(path.join(scratch, "config.toml"))(scratch, ["a.md"])).rejects.toThrow(/could not scan/);
  });
});
