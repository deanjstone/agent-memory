import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// scripts/check.sh must check its own tree whatever directory it is called from
// (memory-mcp#6): another repo's pre-push gate runs it from its own checkout. The script is
// copied into a throwaway repo whose `pnpm` (on PATH) and reindex-acceptance.sh are stubs
// that record the directory they run in, so the test never recurses into the real typecheck,
// build and test run.

const checkSource = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/check.sh");
const identity = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

describe("scripts/check.sh root resolution", () => {
  let scratch: string;
  let repo: string;
  let log: string;
  let stubBin: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...identity } }).trim();
  const runFrom = (cwd: string) =>
    spawnSync("bash", [path.join(repo, "scripts/check.sh")], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...identity, PATH: `${stubBin}:${process.env.PATH}`, HEAVY_LOCK_HELD: "1" },
    });
  const stepDirectories = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => realpathSync(line));
  const stub = (file: string) => {
    writeFileSync(file, `#!/usr/bin/env bash\npwd -P >> ${JSON.stringify(log)}\n`);
    chmodSync(file, 0o755);
  };

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "check-root-")));
    repo = path.join(scratch, "repo");
    stubBin = path.join(scratch, "bin");
    log = path.join(scratch, "step-dirs.log");
    mkdirSync(path.join(repo, "scripts"), { recursive: true });
    mkdirSync(stubBin);
    writeFileSync(log, "");
    copyFileSync(checkSource, path.join(repo, "scripts/check.sh"));
    stub(path.join(repo, "scripts/reindex-acceptance.sh"));
    stub(path.join(stubBin, "pnpm"));
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: init");
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("checks its own tree when run from another git repo", () => {
    const other = path.join(scratch, "other-repo");
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    git(other, "commit", "-q", "--allow-empty", "-m", "chore: init other");
    const otherSha = git(other, "rev-parse", "--short", "HEAD");
    const ownSha = git(repo, "rev-parse", "--short", "HEAD");

    const result = runFrom(other);

    expect(result.status).toBe(0);
    const directories = stepDirectories();
    expect(directories).toHaveLength(5);
    expect(directories.every((directory) => directory === repo)).toBe(true);
    expect(result.stdout.trim()).toBe(`check: pass ${ownSha}`);
    expect(result.stdout).not.toContain(otherSha);
  });

  it("checks its own tree when run from a directory outside any repo", () => {
    const outside = path.join(scratch, "outside");
    mkdirSync(outside);

    const result = runFrom(outside);

    expect(result.status).toBe(0);
    const directories = stepDirectories();
    expect(directories).toHaveLength(5);
    expect(directories.every((directory) => directory === repo)).toBe(true);
  });
});
