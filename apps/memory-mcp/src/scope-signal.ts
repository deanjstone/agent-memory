#!/usr/bin/env node
/**
 * scope-signal.ts
 * The SessionStart scope signal (argus#268) — "N memory entries tagged for
 * this repo", printed on arrival in a repo so a session starts knowing there
 * is relevant memory to pull.
 *
 * Called by argus-config's carryover-signal.sh, which held a comment saying it
 * would "call whatever check mcp-memory exposes" once the schema shipped. This
 * is that check. The matching logic lives in this package because the schema
 * does; the hook supplies the repo and the machine's domain and prints what
 * comes back.
 *
 * Usage:
 *   node dist/scope-signal.js --domain wsl2 [--repo argus]
 *
 * Reads the vault's files, not the store — see services/scopeIndex.ts for why.
 * Needs no credentials and no network, which is what lets it run in a hook.
 *
 * Env:
 *   CAIRN_VAULT_PATH   optional override, defaults to ~/cairn
 *
 * Prints one line when the count is non-zero, nothing when it is zero, and
 * ALWAYS exits 0. A session must never fail to start because of this.
 */
import { countMemoriesForScopes, formatScopeSignal, scopesForRepo } from "./services/scopeIndex.js";

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  if (i === -1) return null;
  const value = process.argv[i + 1];
  return value && !value.startsWith("--") ? value : null;
}

try {
  const domain = argValue("--domain");
  if (!domain) {
    // Not an error worth a non-zero exit — the hook cannot act on it either
    // way, and stderr is where a misconfiguration should surface.
    console.error("scope-signal: --domain is required (all-repos, wsl2, windows, homelab)");
    process.exit(0);
  }

  const repo = argValue("--repo");
  const result = await countMemoriesForScopes(scopesForRepo(repo, domain), repo);
  const line = formatScopeSignal(result, repo);
  if (line) console.log(line);
} catch (err) {
  console.error(`scope-signal: ${err instanceof Error ? err.message : String(err)}`);
}

process.exit(0);
