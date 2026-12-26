// deploy.sh build-publish packages the stdio runtime and publishes it as the GitHub Release
// that fetch-install later installs (argus/1071). It now runs on the `deploy` push (the
// promoted commit), not on every push to main, so a re-run of the deploy workflow for the
// same commit must be a no-op rather than a failure, and the tag must name the promoted
// commit. Each case runs the real script from a throwaway checkout with stubbed gh and
// pnpm, so nothing is built for real or published.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git, makeCheckout, type DeployCheckout } from "./fixtures/deployCheckout.js";

const execFileAsync = promisify(execFile);

let checkout: DeployCheckout;
let stubDir: string;

const stub = async (name: string, body: string) => {
  const file = path.join(stubDir, name);
  await writeFile(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  await chmod(file, 0o755);
};

const runBuildPublish = () =>
  execFileAsync("bash", [path.join(checkout.repo, "deploy.sh"), "build-publish"], {
    env: {
      HOME: stubDir,
      PATH: `${stubDir}:/usr/bin:/bin`,
      STUB_DIR: stubDir,
    },
  });

beforeEach(async () => {
  checkout = makeCheckout(
    ["deploy.sh", "scripts/list-memories-first-prompt.mjs", "scripts/first-prompt-selection.mjs", "scripts/first-prompt-pins.json"],
    true,
  );
  stubDir = await mkdtemp(path.join(tmpdir(), "memory-mcp-publish-"));
  await stub(
    "pnpm",
    `echo "pnpm $*" >> "$STUB_DIR/calls.log"
mkdir -p dist/scripts && : > dist/index.js && : > dist/scripts/sync.js`,
  );
  await stub(
    "gh",
    `echo "gh $*" >> "$STUB_DIR/calls.log"
case "$1 $2" in
  "release view") [[ -f "$STUB_DIR/already-published" ]] ;;
  "release create") cp "$4" "$STUB_DIR/asset.tar.gz" ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac`,
  );
});

afterEach(async () => {
  await rm(stubDir, { recursive: true, force: true });
  await rm(checkout.work, { recursive: true, force: true });
});

describe("deploy.sh build-publish", () => {
  it("publishes memory-mcp-<short sha> to this repo, targeted at the promoted commit", async () => {
    await runBuildPublish();

    const full = git(checkout.repo, "rev-parse", "HEAD");
    const short = git(checkout.repo, "rev-parse", "--short", "HEAD");
    const calls = await readFile(path.join(stubDir, "calls.log"), "utf8");
    expect(calls).toMatch(
      new RegExp(
        `gh release create memory-mcp-${short} \\S+\\.tar\\.gz --repo deanjstone/agent-memory .*--target ${full}`,
      ),
    );
    expect(calls).not.toContain("deanjstone/argus");
  });

  it("ships dist/ and the raw runtime scripts, without source maps", async () => {
    await runBuildPublish();

    const listing = execFileSync("tar", ["-tzf", path.join(stubDir, "asset.tar.gz")], {
      encoding: "utf8",
    }).split("\n");
    expect(listing).toContain("dist/index.js");
    expect(listing).toContain("dist/scripts/sync.js");
    expect(listing).toContain("scripts/list-memories-first-prompt.mjs");
    expect(listing).toContain("scripts/first-prompt-selection.mjs");
    expect(listing).toContain("scripts/first-prompt-pins.json");
    expect(listing.some((line) => line.endsWith(".map"))).toBe(false);
  });

  it("does nothing when the release for this commit already exists (a redeploy)", async () => {
    await writeFile(path.join(stubDir, "already-published"), "");

    const { stdout } = await runBuildPublish();

    const calls = await readFile(path.join(stubDir, "calls.log"), "utf8");
    expect(calls).not.toContain("release create");
    expect(calls).not.toContain("pnpm");
    expect(stdout).toContain("already published");
    expect(existsSync(path.join(stubDir, "asset.tar.gz"))).toBe(false);
  });
});
