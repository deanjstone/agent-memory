import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { StorageState } from "./auth-import";

/**
 * Writes the session where the scrapers read it. `mode` only applies when the
 * file is created, so an existing wider file is tightened explicitly.
 */
export function writeStorageState(file: string, state: StorageState): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}
