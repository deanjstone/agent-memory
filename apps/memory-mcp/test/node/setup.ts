// Points every node test at a throwaway kb git lock (context#209). Without
// this, any suite that drives a mirror write or a reconcile would take the
// machine's real ~/.argus/kb-git.lock — contending with kb-sync and the
// live reconciler on a dev box, and waiting up to 30s on them.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.KB_GIT_LOCK = path.join(mkdtempSync(path.join(tmpdir(), "kb-git-lock-")), "kb-git.lock");

// The suites commit to throwaway repos on main or deploy. A host-wide git hook (the global
// core.hooksPath guard) refuses those commits, so the tests read their own global git config:
// the one default they depend on (a fresh repo starts on main), and no hooks path. Only the
// global file is replaced: bare remotes still run their own hooks/ (the mirror tests install
// pre-receive and post-receive hooks there), and no assertion changes.
const testGlobalGitConfigDir = mkdtempSync(path.join(tmpdir(), "git-global-"));
const testGlobalGitConfig = path.join(testGlobalGitConfigDir, "gitconfig");
writeFileSync(testGlobalGitConfig, "[init]\n\tdefaultBranch = main\n");
process.env.GIT_CONFIG_GLOBAL = testGlobalGitConfig;

// The reveal absorbs synced files through argus-config's hooks/kb-absorb-lib.sh
// (argus#447), which this repo's CI cannot see. Tests get a stand-in for the same
// contract; the real helper has its own suite in argus-config.
process.env.KB_ABSORB_LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "kb-absorb-lib.sh");
