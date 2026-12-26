// memory-mcp#119: stdio-only resolver that finds mirrored SESSIONS/ and ISSUES/
// pages in a throwaway vault checkout, returning relative paths from MEMORY/
// only when a single unambiguous page exists.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVaultSourceResolver } from "../../src/services/vaultSourcePages.js";
import { parseSourceIssue } from "../../src/utils/memoryLinks.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;

async function git(args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd: vaultDir });
}

async function seed(files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(vaultDir, rel)), { recursive: true });
    await writeFile(path.join(vaultDir, rel), body);
  }
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "seed"]);
}

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-source-pages-"));
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
});

afterEach(async () => {
  await rm(vaultDir, { recursive: true, force: true });
});

describe("createVaultSourceResolver", () => {
  it("resolves a session page by filename stem or frontmatter session_id, and returns null when absent", async () => {
    await seed({
      "SESSIONS/2026-12-08-planning.md": "---\nname: 2026-12-08-planning\nsession_id: uuid-aaa-111\n---\n\nNotes.\n",
      "SESSIONS/2026-12-08-other.md": "---\nname: 2026-12-08-other\n---\n\nOther.\n",
    });

    const resolver = createVaultSourceResolver(vaultDir);
    expect(await resolver.resolveSessionPage("2026-12-08-other")).toBe("../SESSIONS/2026-12-08-other.md");
    expect(await resolver.resolveSessionPage("uuid-aaa-111")).toBe("../SESSIONS/2026-12-08-planning.md");
    expect(await resolver.resolveSessionPage("uuid-missing")).toBeNull();
  });

  it("resolves a mirrored issue/PR page by GitHub URL in content or by repo+number filename", async () => {
    await seed({
      "ISSUES/agent-memory-119.md":
        "---\nname: agent-memory-119\nurl: https://github.com/deanjstone/agent-memory/issues/119\n---\n\nClosed issue.\n",
      "ISSUES/agent-memory-42.md": "---\nname: agent-memory-42\n---\n\nClosed PR without URL.\n",
      "ISSUES/agent-memory-1190.md":
        "---\nname: agent-memory-1190\nurl: https://github.com/deanjstone/agent-memory/issues/1190\n---\n\nDifferent issue.\n",
    });

    const resolver = createVaultSourceResolver(vaultDir);
    const ref119 = parseSourceIssue("https://github.com/deanjstone/agent-memory/issues/119")!;
    const ref42 = parseSourceIssue("https://github.com/deanjstone/agent-memory/pull/42")!;
    const ref999 = parseSourceIssue("https://github.com/deanjstone/agent-memory/issues/999")!;

    expect(await resolver.resolveIssuePage(ref119)).toBe("../ISSUES/agent-memory-119.md");
    expect(await resolver.resolveIssuePage(ref42)).toBe("../ISSUES/agent-memory-42.md");
    expect(await resolver.resolveIssuePage(ref999)).toBeNull();
  });

  it("returns null rather than guessing when multiple pages match ambiguously", async () => {
    await seed({
      "ISSUES/a-agent-memory-7.md": "---\nurl: https://github.com/deanjstone/agent-memory/issues/7\n---\n",
      "ISSUES/b-agent-memory-7.md": "---\nurl: https://github.com/deanjstone/agent-memory/issues/7\n---\n",
    });

    const resolver = createVaultSourceResolver(vaultDir);
    const ref7 = parseSourceIssue("https://github.com/deanjstone/agent-memory/issues/7")!;
    expect(await resolver.resolveIssuePage(ref7)).toBeNull();
  });
});
