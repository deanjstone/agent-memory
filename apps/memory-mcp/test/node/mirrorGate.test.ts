// memory-mcp#5 (argus-config#1020, context#417): a mirror push runs the vault's own
// `scripts/check.sh` on the exact commit first. A red commit is repaired once
// (regenerate every hub, split the ones over their cap) and re-checked; if it is
// still red it is held in a local ref and never pushed.
//
// Throwaway vault and bare remote with stand-in check and generator scripts, never
// ~/cairn. The stand-ins model the failure that matters: a hub the generator would
// rewrite but the write's touched-topics filter reverts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deleteContextMirror, writeContextMirror } from "../../src/services/contextMirror.js";
import { reconcileContextMirror } from "../../src/services/contextReconciler.js";
import { DEFAULT_CHECK_TIMEOUT_MS } from "../../src/services/mirrorGate.js";
import { MIRROR_DEADLINE_SECONDS } from "../../src/constants.js";
import { mirrorStatusOf } from "../../src/services/mirrorStatus.js";
import type { Memory, MemoryType, TombstonedMemory } from "../../src/types.js";

const execFileAsync = promisify(execFile);

const git = async (cwd: string, args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd })).stdout.trim();

// Green when every memory is listed in TOPICS/all.md and no memory carries BADLINK.
// GATE_ALWAYS_RED makes it red whatever the tree holds (main already red).
const CHECK_SH = `#!/usr/bin/env bash
set -u
cd "$(dirname "\${BASH_SOURCE[0]}")/.."
[ -n "\${GATE_CHECK_LOG:-}" ] && echo "$(git rev-parse HEAD)" >> "$GATE_CHECK_LOG"
[ -n "\${GATE_ARGS_LOG:-}" ] && echo "$*" >> "$GATE_ARGS_LOG"
if [ -n "\${GATE_ALWAYS_RED:-}" ]; then echo "vault lint: size-cap TOPICS/example-theme-three.md"; echo "check: FAIL at vault lint"; exit 1; fi
if [ -n "\${GATE_SLEEP:-}" ]; then sleep "$GATE_SLEEP"; fi
if [ -n "\${GATE_HOOK:-}" ] && [ ! -e "$GATE_HOOK.done" ]; then touch "$GATE_HOOK.done"; bash "$GATE_HOOK"; fi
if grep -rl BADLINK MEMORY 2>/dev/null; then
  echo "vault lint: wikilink-unresolved"
  # The real check.sh writes the lint's findings to $VAULT_LINT_REPORT; the gate quotes them.
  if [ -n "\${VAULT_LINT_REPORT:-}" ]; then { echo '<details><summary><code>wikilink-unresolved</code>: 1</summary>'; echo; echo '\`\`\`'; grep -rn BADLINK MEMORY; echo '\`\`\`'; echo; echo '</details>'; } > "$VAULT_LINT_REPORT"; fi
  echo "check: FAIL at vault lint"; exit 1
fi
for page in MEMORY/*.md; do
  [ -e "$page" ] || continue
  stem=$(basename "$page" .md)
  if ! grep -q "\\\\[\\\\[MEMORY/$stem.md\\\\]\\\\]" TOPICS/all.md 2>/dev/null; then
    echo "vault lint: unreachable-memory $stem"; echo "check: FAIL at vault lint"; exit 1
  fi
done
echo "check: pass $(git rev-parse --short HEAD)"
`;

// Lists every memory in TOPICS/all.md, whatever topics were asked for: the whole-tree
// behaviour of the real generator. regenerateTopicHubs cuts that back to the touched
// topics; the gate's repair does not.
const GENERATOR_PY = `#!/usr/bin/env python3
import os, sys
from pathlib import Path
root = Path(sys.argv[sys.argv.index("--root") + 1])
with open(os.environ["GATE_GEN_LOG"], "a") as log:
    log.write(" ".join(sys.argv[1:]) + "\\n")
if os.environ.get("GATE_GEN_FAIL"):
    sys.exit(1)
if os.environ.get("GATE_GEN_NO_SPLIT") and "--split" in sys.argv:
    sys.stderr.write("generate_topic_hubs.py: error: unrecognized arguments: --split\\n")
    sys.exit(2)
hubs = root / "TOPICS"
hubs.mkdir(exist_ok=True)
stems = sorted(p.stem for p in (root / "MEMORY").glob("*.md"))
(hubs / "all.md").write_text("".join(f"- [[MEMORY/{s}.md]]\\n" for s in stems))
`;

let vaultDir: string;
let remoteDir: string;
let otherDir: string;
let scratchDir: string;
let checkLog: string;
let genLog: string;
let argsLog: string;
let heartbeatFile: string;
let prevEnv: Record<string, string | undefined>;

const ENV_KEYS = [
  "CAIRN_VAULT_PATH",
  "CAIRN_RECONCILE_HEARTBEAT_FILE",
  "CAIRN_CHECK_TIMEOUT_MS",
  "GATE_CHECK_LOG",
  "GATE_GEN_LOG",
  "GATE_ARGS_LOG",
  "GATE_GEN_FAIL",
  "GATE_GEN_NO_SPLIT",
  "GATE_ALWAYS_RED",
  "GATE_SLEEP",
  "GATE_HOOK",
] as const;

async function install(dir: string, withGate: boolean): Promise<void> {
  if (!withGate) return;
  await mkdir(path.join(dir, "scripts"), { recursive: true });
  await mkdir(path.join(dir, "TOPICS"), { recursive: true });
  await writeFile(path.join(dir, "scripts/check.sh"), CHECK_SH);
  await writeFile(path.join(dir, "scripts/generate_topic_hubs.py"), GENERATOR_PY);
  await writeFile(path.join(dir, "TOPICS/all.md"), "");
  await chmod(path.join(dir, "scripts/check.sh"), 0o755);
}

beforeEach(async () => {
  scratchDir = await mkdtemp(path.join(tmpdir(), "gate-scratch-"));
  vaultDir = await mkdtemp(path.join(tmpdir(), "gate-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "gate-remote-"));
  otherDir = await mkdtemp(path.join(tmpdir(), "gate-other-"));
  checkLog = path.join(scratchDir, "check.log");
  genLog = path.join(scratchDir, "gen.log");
  argsLog = path.join(scratchDir, "args.log");
  heartbeatFile = path.join(scratchDir, "heartbeat.json");

  await git(remoteDir, ["init", "--bare", "-q", "-b", "main"]);
  await git(vaultDir, ["init", "-q", "-b", "main"]);
  await git(vaultDir, ["config", "user.email", "test@example.com"]);
  await git(vaultDir, ["config", "user.name", "Test"]);
  await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n");
  await install(vaultDir, true);
  await git(vaultDir, ["add", "-A"]);
  await git(vaultDir, ["commit", "-q", "-m", "init"]);
  await git(vaultDir, ["remote", "add", "origin", remoteDir]);
  await git(vaultDir, ["push", "-q", "-u", "origin", "main"]);
  await git(tmpdir(), ["clone", "-q", remoteDir, otherDir]);
  await git(otherDir, ["config", "user.email", "other@example.com"]);
  await git(otherDir, ["config", "user.name", "Other"]);

  prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.CAIRN_VAULT_PATH = vaultDir;
  process.env.CAIRN_RECONCILE_HEARTBEAT_FILE = heartbeatFile;
  process.env.GATE_CHECK_LOG = checkLog;
  process.env.GATE_GEN_LOG = genLog;
  process.env.GATE_ARGS_LOG = argsLog;
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
  for (const dir of [scratchDir, vaultDir, remoteDir, otherDir]) await rm(dir, { recursive: true, force: true });
});

const lines = async (file: string): Promise<string[]> =>
  (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);

const originMain = (): Promise<string> => git(remoteDir, ["rev-parse", "main"]);
const heldRefs = async (): Promise<string[]> =>
  (await git(vaultDir, ["for-each-ref", "--format=%(refname)", "refs/memory-mcp/held"])).split("\n").filter(Boolean);
const worktreeCount = async (): Promise<number> =>
  (await git(vaultDir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)?.length ?? 0;

const remember = (key = "gate/one", content = "A fine memory.", topics: string[] = ["alpha"]) =>
  writeContextMirror({ type: "pattern", key, content, description: "d", topics });

describe("the mirror push gate", () => {
  // topics ["all"] keeps TOPICS/all.md in the write's own hub cut, so the commit is green as written.
  it("runs the vault's check on the exact commit it pushes, then pushes", async () => {
    const result = await remember("gate/one", "A fine memory.", ["all"]);

    expect(result).toEqual({ ok: true });
    const runs = await lines(checkLog);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toBe(await originMain());
    expect(await lines(genLog)).toHaveLength(1); // the write's own hub run; no repair
  });
});

// memory-mcp#24: the vault's full check took about 200 s on homelab (its unit tests alone
// 150 to 180 s), past the gate's 75 s, so every mirror commit was held. A mirror commit only
// changes memory files and hubs, so the gate runs the lints and self-tests and leaves the
// unit-test steps out (`--lint-only`, measured at 14 to 17 s on homelab).
describe("the gate runs the vault's lint-only check", () => {
  it("passes --lint-only to the check", async () => {
    expect((await remember("gate/one", "A fine memory.", ["all"])).ok).toBe(true);

    expect(await lines(argsLog)).toEqual(["--lint-only"]);
  });

  it("passes --lint-only on the re-check after a repair and on the baseline run after a hold", async () => {
    process.env.GATE_ALWAYS_RED = "1";

    const result = await remember();

    expect(result.ok).toBe(false);
    const runs = await lines(argsLog);
    expect(runs.length).toBeGreaterThanOrEqual(3); // first, re-check after the repair, baseline
    expect(new Set(runs)).toEqual(new Set(["--lint-only"]));
  });

  it("leaves a 4x margin over the measured 17 s, and fits inside the write's deadline", () => {
    expect(DEFAULT_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(4 * 17_000);
    expect(DEFAULT_CHECK_TIMEOUT_MS).toBeLessThan(MIRROR_DEADLINE_SECONDS * 1000);
  });
});

describe("auto-repair", () => {
  // topics ["alpha"]: the write's hub cut reverts TOPICS/all.md, so the first check is red.
  it("regenerates every hub, amends the commit, and pushes when the re-check passes", async () => {
    const before = await originMain();

    const result = await remember();

    expect(result.ok).toBe(true);
    expect(result.ok && result.gateNote).toMatch(/auto-repaired/);
    const after = await originMain();
    expect(await git(remoteDir, ["rev-list", "--count", `${before}..${after}`])).toBe("1");
    expect(await git(remoteDir, ["show", `${after}:TOPICS/all.md`])).toContain("[[MEMORY/pattern_one.md]]");
    const body = await git(remoteDir, ["log", "-1", "--format=%B", after]);
    expect(body).toMatch(/^memory: pattern\/gate\/one via memory_remember/);
    expect(body).toMatch(/auto-repair: regenerated topic hubs/);
    expect(await heldRefs()).toEqual([]);
    expect(mirrorStatusOf(result)).toBe("written");
  });

  it("passes --split to the whole-tree generator run, after the write's own run split only its hubs", async () => {
    await remember();
    const runs = await lines(genLog);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatch(/--split --only alpha$/);
    expect(runs[1]).toMatch(/^--apply --split --root /);
    expect(runs[1]).not.toContain("--only");
  });

  it("retries the repair without --split when the vault generator has no --split, and pushes", async () => {
    process.env.GATE_GEN_NO_SPLIT = "1";
    const before = await originMain();

    const result = await remember();

    expect(result.ok).toBe(true);
    expect(result.ok && result.gateNote).toMatch(/auto-repaired/);
    expect(await originMain()).not.toBe(before);
    expect(await heldRefs()).toEqual([]);
    // The write's own run (split refused, then the plain fallback), then the repair (split refused, then plain).
    const runs = await lines(genLog);
    expect(runs).toHaveLength(4);
    expect(runs[2]).toMatch(/^--apply --split --root /);
    expect(runs[3]).toMatch(/^--apply --root /);
    expect(runs[3]).not.toContain("--split");
  });

  it("checks the amended commit, not the one it replaced", async () => {
    await remember();
    const runs = await lines(checkLog);
    expect(runs).toHaveLength(2);
    expect(runs[0]).not.toBe(runs[1]);
    expect(runs[1]).toBe(await originMain());
  });
});

describe("hold", () => {
  it("holds a commit the repair cannot fix: nothing pushed, a held ref keeps it, an error says so", async () => {
    const before = await originMain();
    const liveHead = await git(vaultDir, ["rev-parse", "HEAD"]);

    const result = await remember("gate/bad", "this has a BADLINK in it");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/held/);
    expect(result.error).toMatch(/not pushed/i);
    expect(result.error).toMatch(/wikilink-unresolved/);
    // The reply names the page and the line of the finding, not only the rule's count (memory-mcp#109).
    expect(result.error).toMatch(/MEMORY\/pattern_bad\.md:\d+:.*BADLINK/);
    expect(mirrorStatusOf(result)).toBe("failed");
    expect(await originMain()).toBe(before);
    expect(await git(vaultDir, ["rev-parse", "HEAD"])).toBe(liveHead);
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
    expect(await worktreeCount()).toBe(1);

    const refs = await heldRefs();
    expect(refs).toHaveLength(1);
    expect(result.error).toContain(refs[0]);
    expect(await git(vaultDir, ["show", `${refs[0]}:MEMORY/pattern_bad.md`])).toContain("BADLINK");
  });

  it("says main is already red when the check fails without the commit too", async () => {
    process.env.GATE_ALWAYS_RED = "1";
    const before = await originMain();

    const result = await remember();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/main is already red/);
    expect(await originMain()).toBe(before);
    expect(await worktreeCount()).toBe(1);
  });

  it("says the commit broke it when the parent passes", async () => {
    const result = await remember("gate/bad", "BADLINK");
    expect(!result.ok && result.error).toMatch(/passes without this commit/);
  });

  it("holds a repair that could not run", async () => {
    process.env.GATE_GEN_FAIL = "1";
    const before = await originMain();

    const result = await remember();

    expect(result.ok).toBe(false);
    expect(await originMain()).toBe(before);
    expect(await heldRefs()).toHaveLength(1);
  });

  it("kills a check that outlives its timeout, and holds", async () => {
    process.env.GATE_SLEEP = "30";
    process.env.CAIRN_CHECK_TIMEOUT_MS = "400";
    const before = await originMain();

    const result = await remember();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/timed out/);
    expect(await originMain()).toBe(before);
  });

  it("holds a forget too", async () => {
    // Land a page first (all hubs listed so the vault is green), then make main red.
    expect((await remember("gate/one", "A fine memory.", ["all"])).ok).toBe(true);
    process.env.GATE_ALWAYS_RED = "1";
    const before = await originMain();

    const result = await deleteContextMirror({ type: "pattern", key: "gate/one" });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/held/);
    expect(await originMain()).toBe(before);
    expect(await git(remoteDir, ["ls-tree", "--name-only", "main", "MEMORY/"])).toContain("pattern_one.md");
  });

  it("checks again after a rebase onto another writer's push, and holds if that tree is red", async () => {
    const hook = path.join(scratchDir, "hook.sh");
    // Runs once, inside the first check: another machine pushes a page carrying BADLINK, so
    // our push is refused, the commit is replayed on top of it, and only a second run can see it.
    await writeFile(
      hook,
      `#!/usr/bin/env bash
git -C "${otherDir}" pull -q --ff-only origin main
mkdir -p "${otherDir}/MEMORY"
echo BADLINK > "${otherDir}/MEMORY/theirs.md"
git -C "${otherDir}" add -A
git -C "${otherDir}" commit -q -m theirs
git -C "${otherDir}" push -q origin main
`
    );
    process.env.GATE_HOOK = hook;

    // Green as written, so the first gate passes untouched and the push is what loses the race.
    const result = await remember("gate/one", "A fine memory.", ["all"]);

    expect(result.ok).toBe(false);
    expect(await git(remoteDir, ["log", "-1", "--format=%s", "main"])).toBe("theirs");
    expect(await heldRefs()).toHaveLength(1);
  });
});

// memory-mcp#28: another writer (the store-to-files reconciler) adds the same page with other
// bytes, so replaying our commit onto theirs conflicts add/add. The write is redone once from a
// fresh origin/main instead of failing with "could not rebase".
describe("a push race whose replay conflicts", () => {
  const theirPage = "---\nname: pattern_one\ndescription: theirs\ntype: pattern\ntopics:\n  - all\n---\nTheir body.\n";

  const raceHook = async (): Promise<string> => {
    const hook = path.join(scratchDir, "race.sh");
    const page = path.join(scratchDir, "their-page.md");
    await writeFile(page, theirPage);
    await writeFile(
      hook,
      `#!/usr/bin/env bash
git -C "${otherDir}" pull -q --ff-only origin main
mkdir -p "${otherDir}/MEMORY"
cp "${page}" "${otherDir}/MEMORY/pattern_one.md"
echo "- [[MEMORY/pattern_one.md]]" > "${otherDir}/TOPICS/all.md"
git -C "${otherDir}" add -A
git -C "${otherDir}" commit -q -m theirs
git -C "${otherDir}" push -q origin main
`
    );
    return hook;
  };

  it("redoes the write from the fresh origin/main and publishes it", async () => {
    process.env.GATE_HOOK = await raceHook();

    const result = await remember("gate/one", "A fine memory.", ["all"]);

    expect(result).toEqual({ ok: true });
    const page = await git(remoteDir, ["show", "main:MEMORY/pattern_one.md"]);
    expect(page).toContain("A fine memory.");
    expect(page).not.toContain("Their body.");
    expect(await git(remoteDir, ["log", "--format=%s", "-3", "main"])).toMatch(/memory: pattern\/gate\/one via memory_remember\ntheirs/);
    expect(await heldRefs()).toHaveLength(0);
    expect(await worktreeCount()).toBe(1);
  });

  it("redoes a forget whose replay conflicts with an edit of the page", async () => {
    expect((await remember("gate/one", "A fine memory.", ["all"])).ok).toBe(true);
    const hook = path.join(scratchDir, "race-forget.sh");
    await writeFile(
      hook,
      `#!/usr/bin/env bash
git -C "${otherDir}" pull -q --ff-only origin main
echo "edited elsewhere" >> "${otherDir}/MEMORY/pattern_one.md"
git -C "${otherDir}" add -A
git -C "${otherDir}" commit -q -m theirs
git -C "${otherDir}" push -q origin main
`
    );
    process.env.GATE_HOOK = hook;

    const result = await deleteContextMirror({ type: "pattern", key: "gate/one" });

    expect(result.ok).toBe(true);
    expect(await git(remoteDir, ["ls-tree", "--name-only", "main", "MEMORY/"])).not.toContain("pattern_one.md");
  });
});

// memory-mcp#112: another writer re-splits the hub this page sits in and rewrites its `topics:`. Our
// body change replays onto that without a conflict, so the rebase succeeds and the page on disk holds
// their topics with our body. Nothing is redone here, so the write must adopt the retag itself.
describe("a push race whose replay is clean but re-tags the page", () => {
  const hubSplitHook = async (): Promise<string> => {
    const hook = path.join(scratchDir, "race-split.sh");
    await writeFile(
      hook,
      `#!/usr/bin/env bash
git -C "${otherDir}" pull -q --ff-only origin main
sed -i 's/^  - all$/  - all-2/' "${otherDir}/MEMORY/pattern_one.md"
echo "- [[MEMORY/pattern_one.md]]" > "${otherDir}/TOPICS/all-2.md"
git -C "${otherDir}" add -A
git -C "${otherDir}" commit -q -m "split: move pattern_one to all-2"
git -C "${otherDir}" push -q origin main
`
    );
    return hook;
  };

  it("publishes the write and keeps the retag the other writer pushed", async () => {
    expect((await remember("gate/one", "Old body.", ["all"])).ok).toBe(true);
    process.env.GATE_HOOK = await hubSplitHook();

    const result = await remember("gate/one", "A fine memory.", ["all"]);

    expect(result).toEqual({ ok: true });
    const page = await git(remoteDir, ["show", "main:MEMORY/pattern_one.md"]);
    expect(page).toContain("  - all-2");
    expect(page).toContain("A fine memory.");
    expect(await heldRefs()).toHaveLength(0);
  });
});

describe("a vault with no scripts/check.sh", () => {
  it("is pushed ungated", async () => {
    await rm(path.join(vaultDir, "scripts/check.sh"));
    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "drop check"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);

    const result = await writeContextMirror({ type: "pattern", key: "gate/plain", content: "x", description: "d" });

    expect(result).toEqual({ ok: true });
    expect(await lines(checkLog)).toHaveLength(0);
  });
});

// The reconciler's heartbeat is the durable surface: ok:false plus the held refs.
class FakeStore {
  rows: Memory[] = [];
  tombstones: TombstonedMemory[] = [];
  add(key: string, content: string): void {
    this.rows.push({
      id: `id-${this.rows.length + 1}`,
      key,
      content,
      tags: ["source:test"],
      type: "pattern" as MemoryType,
      created_at: "2026-11-16T00:00:00.000Z",
      updated_at: "2026-11-16T00:00:00.000Z",
      content_hash: null,
      applies_to: null,
    });
  }
  async getTombstonedMemories(): Promise<TombstonedMemory[]> {
    return this.tombstones;
  }
  async getAllMemories(): Promise<Memory[]> {
    return this.rows.map((r) => ({ ...r, tags: [...r.tags] }));
  }
  async stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]): Promise<Memory | null> {
    const row = this.rows.find((memory) => memory.key === key && memory.updated_at === expectedUpdatedAt);
    if (!row) return null;
    row.tags = tags;
    return { ...row, tags: [...row.tags] };
  }
  async upsertMemory(key: string, content: string, tags: string[]): Promise<Memory> {
    const row = this.rows.find((r) => r.key === key);
    if (!row) throw new Error(`no row ${key}`);
    row.content = content;
    row.tags = tags;
    return { ...row, tags: [...row.tags] };
  }
}

describe("the reconciler", () => {
  it("publishes a batch whose rebase re-tags a page another writer split, and checks the page as it landed", async () => {
    expect((await remember("gate/one", "Old body.", ["all"])).ok).toBe(true);
    const hook = path.join(scratchDir, "batch-race-split.sh");
    await writeFile(
      hook,
      `#!/usr/bin/env bash
git -C "${otherDir}" pull -q --ff-only origin main
sed -i 's/^  - all$/  - all-2/' "${otherDir}/MEMORY/pattern_one.md"
echo "- [[MEMORY/pattern_one.md]]" > "${otherDir}/TOPICS/all-2.md"
git -C "${otherDir}" add -A
git -C "${otherDir}" commit -q -m "split: move pattern_one to all-2"
git -C "${otherDir}" push -q origin main
`
    );
    process.env.GATE_HOOK = hook;
    const store = new FakeStore();
    store.add("gate/one", "A fine memory.");

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const page = await git(remoteDir, ["show", "main:MEMORY/pattern_one.md"]);
    expect(page).toContain("  - all-2");
    expect(page).toContain("A fine memory.");
    expect(await heldRefs()).toHaveLength(0);
  });

  it("holds a red run, reports it as an error and lists the held ref in the heartbeat", async () => {
    const store = new FakeStore();
    store.add("gate/bad", "BADLINK in the body");
    const before = await originMain();

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/held/);
    expect(await originMain()).toBe(before);
    const heartbeat = JSON.parse(await readFile(heartbeatFile, "utf8"));
    expect(heartbeat.ok).toBe(false);
    expect(heartbeat.held).toHaveLength(1);
    expect(heartbeat.held[0]).toMatchObject({ ref: (await heldRefs())[0] });
    expect(typeof heartbeat.held[0].subject).toBe("string");
  });

  it("keeps one held ref for a page held again with the same content, not one per run (memory-mcp#120)", async () => {
    const store = new FakeStore();
    store.add("gate/bad", "BADLINK in the body");
    await reconcileContextMirror({ service: store });
    await reconcileContextMirror({ service: store });
    await reconcileContextMirror({ service: store });

    expect(await heldRefs()).toHaveLength(1);
  });

  it("clears held refs once a later run publishes cleanly", async () => {
    const store = new FakeStore();
    store.add("gate/bad", "BADLINK in the body");
    await reconcileContextMirror({ service: store });
    expect(await heldRefs()).toHaveLength(1);

    store.rows[0].content = "fixed body";
    const second = await reconcileContextMirror({ service: store });

    expect(second.ok).toBe(true);
    expect(await heldRefs()).toEqual([]);
    expect(JSON.parse(await readFile(heartbeatFile, "utf8")).held).toBeUndefined();
  });
});
