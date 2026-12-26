import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// scripts/check.sh must check x-mcp's own tree whatever directory it is called from
// (x-mcp#8): the vault's pre-push gate runs it from another repo's checkout. A fake `pnpm`
// on PATH records the directory each step runs in, so the test never recurses into the
// real typecheck and test run.

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const script = join(root, "scripts/check.sh");
const identity = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

describe("scripts/check.sh root resolution", () => {
  let scratch: string;
  let stubBin: string;
  let log: string;

  const runFrom = (cwd: string) =>
    spawnSync("bash", [script], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...identity, PATH: `${stubBin}:${process.env.PATH}`, HEAVY_LOCK_HELD: "1" },
    });
  const stepDirectories = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => realpathSync(line));

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "x-mcp-check-root-")));
    stubBin = join(scratch, "bin");
    log = join(scratch, "pnpm-dirs.log");
    execFileSync("mkdir", [stubBin]);
    writeFileSync(log, "");
    const pnpm = join(stubBin, "pnpm");
    writeFileSync(pnpm, `#!/usr/bin/env bash\npwd -P >> ${JSON.stringify(log)}\n`);
    chmodSync(pnpm, 0o755);
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("checks x-mcp's tree when run from another git repo", () => {
    const other = join(scratch, "other-repo");
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    execFileSync("git", ["-C", other, "commit", "-q", "--allow-empty", "-m", "chore: init"], {
      env: { ...process.env, ...identity },
    });
    const otherSha = execFileSync("git", ["-C", other, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const ownSha = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const result = runFrom(other);

    expect(result.status).toBe(0);
    expect(stepDirectories()).toEqual([root, root, root]);
    expect(result.stdout.trim()).toBe(`check: pass ${ownSha}`);
    expect(result.stdout).not.toContain(otherSha);
  });

  it("checks x-mcp's tree when run from a directory outside any repo", () => {
    const result = runFrom(scratch);

    expect(result.status).toBe(0);
    expect(stepDirectories()).toEqual([root, root, root]);
  });
});
