// What a markdown link may name in the vault, read from its git index (memory-mcp#120). The reconciler
// asks this before it stages a page, so a page whose link names nothing is refused alone instead
// of holding the batch at the vault's gate. Stdio-only: it spawns git in a vault checkout.
//
// Resolves the way the vault's lint does (scripts/vault_lint.py, Resolver): a file name or a path
// suffix, with or without .md, case-insensitive; then, failing that, a frontmatter `name:`.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { CAIRN_MEMORY_SUBDIR } from "../utils/vaultPaths.js";
import { safeDecode } from "../utils/wikilinks.js";

const execFileAsync = promisify(execFile);
// A vault of ~15k tracked files lists to about 1 MB; leave room for it to grow.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface VaultLinkTargets {
  /** A file whose name or path suffix is `target`. Synchronous: it reads the list fetched once. */
  fileNamed(target: string): boolean;
  /** A tracked .md file whose frontmatter `name:` is `target`. Asks git grep, so call it only for a miss. */
  frontmatterNamed(target: string): Promise<boolean>;
  /**
   * Whether a vault-internal markdown `.md` href written inside `fromDir` (default `MEMORY`)
   * resolves to a tracked non-hidden file, matching cairn's `reachability_lint.py`
   * (root-relative first, then doc-relative, case-insensitive; memory-mcp#218).
   */
  resolvesHref?(href: string, fromDir?: string, excludedPaths?: ReadonlySet<string>): boolean;
}

const NO_MATCH_EXIT_CODE = 1;

/**
 * Lowercased vault-relative posix paths a markdown `.md` href from `fromDir` may resolve to
 * under `reachability_lint.py`'s `_resolve_md_target`: root-relative and doc-relative.
 */
export function vaultHrefCandidates(href: string, fromDir: string = CAIRN_MEMORY_SUBDIR): string[] {
  const withoutAnchor = safeDecode(href.trim().split("#")[0]);
  if (!withoutAnchor) return [];
  const rootRelative = path.posix.normalize(withoutAnchor).replace(/^\.\//, "").toLowerCase();
  const docRelative = path.posix
    .normalize(fromDir ? path.posix.join(fromDir, withoutAnchor) : withoutAnchor)
    .replace(/^\.\//, "")
    .toLowerCase();
  return rootRelative === docRelative ? [rootRelative] : [rootRelative, docRelative];
}

function addNameForms(names: Set<string>, relPath: string): void {
  const lowered = relPath.toLowerCase();
  const withoutMd = lowered.endsWith(".md") ? lowered.slice(0, -3) : lowered;
  for (const form of [lowered, withoutMd]) {
    const segments = form.split("/");
    for (let start = 0; start < segments.length; start++) names.add(segments.slice(start).join("/"));
  }
}

function isHidden(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment.startsWith("."));
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function vaultLinkTargets(vault: string): Promise<VaultLinkTargets> {
  // -z: without it git quotes and escapes a path with non-ASCII characters, so such a page never matched.
  const { stdout } = await execFileAsync("git", ["ls-files", "-z"], { cwd: vault, maxBuffer: GIT_MAX_BUFFER });
  const names = new Set<string>();
  const trackedPaths = new Set<string>();
  for (const relPath of stdout.split("\0")) {
    if (relPath !== "" && !isHidden(relPath)) {
      addNameForms(names, relPath);
      trackedPaths.add(relPath.toLowerCase());
    }
  }

  return {
    fileNamed: (target) => {
      const key = target.trim().toLowerCase().replace(/\.md$/, "");
      return names.has(key);
    },
    resolvesHref: (href, fromDir = CAIRN_MEMORY_SUBDIR, excludedPaths) => {
      const candidates = vaultHrefCandidates(href, fromDir);
      return candidates.some((candidate) => trackedPaths.has(candidate) && !excludedPaths?.has(candidate));
    },
    frontmatterNamed: async (target) => {
      const name = escapeRegex(target.trim());
      const pattern = `^name:[[:space:]]*["']?${name}["']?[[:space:]]*$`;
      try {
        await execFileAsync("git", ["grep", "-q", "-i", "-E", "-e", pattern, "--", "*.md"], {
          cwd: vault,
          maxBuffer: GIT_MAX_BUFFER,
        });
        // execFile resolves only on exit 0, which is a match under -q.
        return true;
      } catch (err) {
        // git grep exits 1 when nothing matches; any other failure is not a miss, so it is raised.
        if ((err as { code?: number }).code === NO_MATCH_EXIT_CODE) return false;
        throw err;
      }
    },
  };
}
