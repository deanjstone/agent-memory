// Stdio-only: resolves mirrored SESSIONS/ and ISSUES/ pages from a cairn
// vault checkout using git ls-files / git grep (memory-mcp#119).
// Never import this from src/worker.ts — CF Workers has no filesystem or git.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ParsedIssueRef, SourcePageResolver } from "../utils/memoryLinks.js";
import { vaultPath as defaultVaultPath } from "../utils/vaultPaths.js";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const NO_MATCH_EXIT_CODE = 1;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function relativeFromMemory(vaultRelPath: string): string {
  return `../${vaultRelPath.replace(/^\/+/, "")}`;
}

async function listTrackedMarkdown(vault: string, subdir: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["ls-files", "--", subdir], {
      cwd: vault,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.endsWith(".md") && !line.split("/").some((seg) => seg.startsWith(".")));
  } catch {
    return [];
  }
}

async function gitGrepFiles(vault: string, pattern: string, subdir: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["grep", "-l", "-i", "-E", "-e", pattern, "--", `${subdir}/*.md`, `${subdir}/**/*.md`], {
      cwd: vault,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    if ((err as { code?: number }).code === NO_MATCH_EXIT_CODE) return [];
    return [];
  }
}

export function createVaultSourceResolver(vault: string = defaultVaultPath()): SourcePageResolver {
  let sessionFilesPromise: Promise<string[]> | null = null;
  let issueFilesPromise: Promise<string[]> | null = null;

  const sessionFiles = (): Promise<string[]> => {
    if (!sessionFilesPromise) sessionFilesPromise = listTrackedMarkdown(vault, "SESSIONS");
    return sessionFilesPromise;
  };
  const issueFiles = (): Promise<string[]> => {
    if (!issueFilesPromise) issueFilesPromise = listTrackedMarkdown(vault, "ISSUES");
    return issueFilesPromise;
  };

  return {
    async resolveSessionPage(sessionId: string): Promise<string | null> {
      const id = sessionId.trim();
      if (!id) return null;
      const files = await sessionFiles();
      if (files.length === 0) return null;

      const lower = id.toLowerCase().replace(/\.md$/, "");
      const byFile = files.filter((rel) => {
        const base = rel.split("/").pop()?.toLowerCase().replace(/\.md$/, "") ?? "";
        return base === lower || base.endsWith(`-${lower}`) || base.endsWith(`_${lower}`);
      });
      if (byFile.length === 1) return relativeFromMemory(byFile[0]);
      if (byFile.length > 1) return null;

      const escaped = escapeRegex(id);
      const pattern = `^(session_id|originSessionId|name):[[:space:]]*["']?${escaped}["']?[[:space:]]*$`;
      const byFrontmatter = await gitGrepFiles(vault, pattern, "SESSIONS");
      return byFrontmatter.length === 1 ? relativeFromMemory(byFrontmatter[0]) : null;
    },

    async resolveIssuePage(ref: ParsedIssueRef): Promise<string | null> {
      const files = await issueFiles();
      if (files.length === 0) return null;

      const ownerEsc = escapeRegex(ref.owner);
      const repoEsc = escapeRegex(ref.repo);
      const urlPattern = `https://github\\.com/${ownerEsc}/${repoEsc}/(issues|pull)/${ref.number}([^0-9]|$)`;
      const byUrl = await gitGrepFiles(vault, urlPattern, "ISSUES");
      if (byUrl.length === 1) return relativeFromMemory(byUrl[0]);
      if (byUrl.length > 1) return null;

      const repoLower = ref.repo.toLowerCase();
      const ownerLower = ref.owner.toLowerCase();
      const num = String(ref.number);
      const candidateBases = new Set([
        `${repoLower}-${num}`,
        `${repoLower}_${num}`,
        `${ownerLower}-${repoLower}-${num}`,
        `${ownerLower}_${repoLower}_${num}`,
        `pr-${repoLower}-${num}`,
        `issue-${repoLower}-${num}`,
      ]);
      const byName = files.filter((rel) => {
        const lower = rel.toLowerCase().replace(/\.md$/, "");
        const withoutPrefix = lower.startsWith("issues/") ? lower.slice("issues/".length) : lower;
        const base = withoutPrefix.split("/").pop() ?? "";
        if (candidateBases.has(base)) return true;
        if (withoutPrefix === `${repoLower}/${num}` || withoutPrefix === `${ownerLower}/${repoLower}/${num}`) return true;
        return base.startsWith(`${repoLower}-${num}-`) || base.startsWith(`${ownerLower}-${repoLower}-${num}-`);
      });
      return byName.length === 1 ? relativeFromMemory(byName[0]) : null;
    },
  };
}
