// Where the ~/cairn vault and its memory directory are (argus#570). The one
// resolver for every service that reads or writes the vault, and for
// sync-files-to-supabase: three of them used to define their own, and had
// already drifted on how they found the home directory.
//
// Read on every call, not once at import: tests and the reindex acceptance run
// point CAIRN_VAULT_PATH at a scratch vault per run.
//
// Imports node: builtins only: tsconfig.shared.json compiles this source a
// second time into dist/scripts/vaultPaths.js, a sibling of the script that
// imports it.

import os from "node:os";
import path from "node:path";

// The vault's memory directory (context#316, ADR-009).
export const CAIRN_MEMORY_SUBDIR = "MEMORY";

// The vault's root index file. Defined here, not in constants.ts, because this
// module is the one the scripts compile a second time (tsconfig.shared.json)
// and constants.ts is not (argus#708).
export const CAIRN_INDEX_FILE = "MEMORY.md";

export function vaultPath(): string {
  return process.env.CAIRN_VAULT_PATH ?? path.join(os.homedir(), "cairn");
}

// The directory memory pages are written to. Takes the vault rather than
// defaulting to vaultPath(): the mirror writes into a scratch worktree of the
// vault first (withPublishedVault), and a default would silently send those
// writes to the live tree.
export function memoryDir(vault: string): string {
  return path.join(vault, CAIRN_MEMORY_SUBDIR);
}

// Every directory a reader should look in for memory pages. Kept as a list so
// the readers that iterate it need not change; it may be absent.
export function memoryReadDirs(vault: string): string[] {
  return [memoryDir(vault)];
}
