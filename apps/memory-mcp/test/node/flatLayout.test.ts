// context#316 / ADR-009: the flat MEMORY/ layout. Same harness as
// contextMirror.test.ts — a throwaway vault with a local bare "origin", never
// ~/cairn. Covers the write path (memory_remember lands in MEMORY/ with
// `topics`, no staging folder, no index lines), forget, the reconciler and the
// readers.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { deleteContextMirror, writeContextMirror } from "../../src/services/contextMirror.js";
import { countMemoriesForScopes } from "../../src/services/scopeIndex.js";
import { reconcileContextMirror } from "../../src/services/contextReconciler.js";
import { mirrorStatusOf } from "../../src/services/mirrorStatus.js";
import { readFrontmatter } from "../../src/utils/frontmatter.js";
import type { Memory, MemoryType, TombstonedMemory } from "../../src/types.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;
let remoteDir: string;
let stateDir: string;
const saved: Record<string, string | undefined> = {};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(
    () => true,
    () => false
  );
}

async function onOrigin(file: string): Promise<string | null> {
  await git(vaultDir, ["fetch", "-q", "origin", "main"]);
  return git(vaultDir, ["show", `origin/main:${file}`]).catch(() => null);
}

async function seedVault(files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(vaultDir, rel)), { recursive: true });
    await writeFile(path.join(vaultDir, rel), body);
  }
  await git(vaultDir, ["add", "-A"]);
  await git(vaultDir, ["commit", "-q", "-m", "seed"]);
  await git(vaultDir, ["push", "-q", "origin", "main"]);
}

const FLAT_ROOT = "# Memory Index\n\n- [Homelab](TOPICS/homelab.md) — the box\n";
// A hub generator that does nothing: these suites are about the page, argus#1053 about the hubs.
const NO_HUB_GENERATOR = "#!/usr/bin/env python3\n";
const HUB = "---\nname: homelab\ntype: topic\n---\n# Homelab\n\nThe box.\n";

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-flat-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "mcp-flat-remote-"));
  stateDir = await mkdtemp(path.join(tmpdir(), "mcp-flat-state-"));
  await git(remoteDir, ["init", "--bare", "-q"]);
  await git(vaultDir, ["init", "-q", "-b", "main"]);
  await git(vaultDir, ["config", "user.email", "test@example.com"]);
  await git(vaultDir, ["config", "user.name", "Test"]);
  await git(vaultDir, ["remote", "add", "origin", remoteDir]);
  for (const key of [
    "CAIRN_VAULT_PATH",
    "CAIRN_RECONCILE_STATE_FILE",
    "CAIRN_RECONCILE_HEARTBEAT_FILE",
  ]) {
    saved[key] = process.env[key];
  }
  process.env.CAIRN_VAULT_PATH = vaultDir;
  process.env.CAIRN_RECONCILE_STATE_FILE = path.join(stateDir, "state.json");
  process.env.CAIRN_RECONCILE_HEARTBEAT_FILE = path.join(stateDir, "heartbeat.json");
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(vaultDir, { recursive: true, force: true });
  await rm(remoteDir, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

describe("flat layout: memory_remember", () => {
  beforeEach(async () => {
    await seedVault({ "MEMORY.md": FLAT_ROOT, "TOPICS/homelab.md": HUB, "MEMORY/.gitkeep": "", "scripts/generate_topic_hubs.py": NO_HUB_GENERATOR });
  });

  it("writes straight into MEMORY/ with topics in the frontmatter, and publishes it", async () => {
    const result = await writeContextMirror({
      type: "fact",
      key: "homelab/new-thing",
      content: "A new homelab fact.",
      description: "A new homelab fact",
      topics: ["homelab", "ci-runners"],
    });

    expect(result).toEqual({ ok: true });
    expect(mirrorStatusOf(result)).toBe("written");

    const page = await readFile(path.join(vaultDir, "MEMORY", "fact_new_thing.md"), "utf8");
    const fm = readFrontmatter(page);
    expect(fm.scalar("type")).toBe("fact");
    expect(fm.list("topics")).toEqual(["homelab", "ci-runners"]);
    expect(page).toContain("topics:\n  - homelab\n  - ci-runners\n");
    expect(page).not.toMatch(/^topic:/m);
    expect(await onOrigin("MEMORY/fact_new_thing.md")).toBe(page);
  });

  it("writes no index lines and leaves root MEMORY.md and the hubs alone", async () => {
    await writeContextMirror({ type: "fact", key: "homelab/new-thing", content: "Body.", topics: ["homelab"] });

    expect(await readdir(path.join(vaultDir, "MEMORY"))).not.toContainEqual(expect.stringMatching(/^_index/));
    expect(await readFile(path.join(vaultDir, "MEMORY.md"), "utf8")).toBe(FLAT_ROOT);
    expect(await readFile(path.join(vaultDir, "TOPICS", "homelab.md"), "utf8")).toBe(HUB);
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
  });

  it("files a memory with no topic under the fallback topic so the lint's one-topic rule holds", async () => {
    await writeContextMirror({ type: "fact", key: "no/topic", content: "Body." });

    const page = await readFile(path.join(vaultDir, "MEMORY", "fact_topic.md"), "utf8");
    expect(readFrontmatter(page).list("topics")).toEqual(["argus"]);
  });

  it("keeps the topics an update does not mention, and replaces them when it does", async () => {
    await writeContextMirror({ type: "fact", key: "a/b", content: "One.", topics: ["homelab", "example-theme-eight"] });

    await writeContextMirror({ type: "fact", key: "a/b", content: "Two.", reason: "edit" });
    let page = await readFile(path.join(vaultDir, "MEMORY", "fact_b.md"), "utf8");
    expect(readFrontmatter(page).list("topics")).toEqual(["homelab", "example-theme-eight"]);
    expect(page).toContain("Two.");

    await writeContextMirror({ type: "fact", key: "a/b", content: "Two.", topics: ["example-theme-one"], reason: "retopic" });
    page = await readFile(path.join(vaultDir, "MEMORY", "fact_b.md"), "utf8");
    expect(readFrontmatter(page).list("topics")).toEqual(["example-theme-one"]);
  });

  it("carries a legacy single `topic:` scalar forward as the first topic", async () => {
    await seedVault({
      "MEMORY/fact_old.md": "---\nname: fact_old\ndescription: old\ntype: fact\ntopic: homelab\n---\n\nOld body.\n",
    });

    await writeContextMirror({ type: "fact", key: "old", content: "New body.", reason: "edit" });

    const page = await readFile(path.join(vaultDir, "MEMORY", "fact_old.md"), "utf8");
    expect(readFrontmatter(page).list("topics")).toEqual(["homelab"]);
    expect(page).not.toMatch(/^topic:/m);
  });

  it("is idempotent: the same call twice commits once", async () => {
    await writeContextMirror({ type: "fact", key: "a/b", content: "Same.", topics: ["homelab"] });
    const before = (await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim();
    await writeContextMirror({ type: "fact", key: "a/b", content: "Same.", topics: ["homelab"], reason: "again" });
    expect((await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim()).toBe(before);
  });
});

describe("a vault with no MEMORY/ yet", () => {
  it("lets a write create MEMORY/", async () => {
    await seedVault({ "MEMORY.md": FLAT_ROOT });

    const result = await writeContextMirror({ type: "fact", key: "first", content: "Body.", topics: ["homelab"] });

    expect(result.ok).toBe(true);
    expect(await exists(path.join(vaultDir, "MEMORY", "fact_first.md"))).toBe(true);
  });
});

describe("flat layout: forget", () => {
  it("removes the page and leaves root MEMORY.md and the hubs alone", async () => {
    await seedVault({ "MEMORY.md": FLAT_ROOT, "TOPICS/homelab.md": HUB, "MEMORY/.gitkeep": "", "scripts/generate_topic_hubs.py": NO_HUB_GENERATOR });
    await writeContextMirror({ type: "fact", key: "doomed", content: "Body.", topics: ["homelab"] });

    const result = await deleteContextMirror({ type: "fact", key: "doomed" });

    expect(result.ok).toBe(true);
    expect(await exists(path.join(vaultDir, "MEMORY", "fact_doomed.md"))).toBe(false);
    expect(await onOrigin("MEMORY/fact_doomed.md")).toBeNull();
    expect(await readFile(path.join(vaultDir, "MEMORY.md"), "utf8")).toBe(FLAT_ROOT);
    expect(await readFile(path.join(vaultDir, "TOPICS", "homelab.md"), "utf8")).toBe(HUB);
  });
});

class FakeStore {
  rows: Memory[] = [];
  tombstones: TombstonedMemory[] = [];
  add(r: Partial<Memory>): void {
    this.rows.push({
      id: `id-${this.rows.length + 1}`,
      key: r.key ?? "k",
      content: r.content ?? "content",
      tags: [],
      type: (r.type ?? "pattern") as MemoryType,
      created_at: "2026-08-27T00:00:00.000Z",
      updated_at: "2026-08-27T00:00:00.000Z",
      content_hash: null,
      applies_to: r.applies_to ?? null,
    });
  }
  async getTombstonedMemories(): Promise<TombstonedMemory[]> {
    return this.tombstones;
  }
  async getAllMemories(limit = 1000): Promise<Memory[]> {
    return this.rows.slice(0, limit);
  }
  async stampSourceIfUnchanged(key: string, expectedUpdatedAt: string, tags: string[]): Promise<Memory | null> {
    const row = this.rows.find((memory) => memory.key === key && memory.updated_at === expectedUpdatedAt);
    if (!row) return null;
    row.tags = tags;
    return row;
  }
  async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType): Promise<Memory> {
    this.add({ key, content, type });
    return this.rows[this.rows.length - 1];
  }
}

describe("flat layout: reconciler", () => {
  beforeEach(async () => {
    await seedVault({ "MEMORY.md": FLAT_ROOT, "TOPICS/homelab.md": HUB, "MEMORY/.gitkeep": "", "scripts/generate_topic_hubs.py": NO_HUB_GENERATOR });
  });

  it("materialises a Worker-written row into MEMORY/ under the fallback topic, with no index files", async () => {
    const store = new FakeStore();
    store.add({ key: "worker/first-write", content: "Written through the Worker.", type: "pattern", applies_to: ["homelab"] });

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(1);
    const page = await readFile(path.join(vaultDir, "MEMORY", "pattern_first_write.md"), "utf8");
    const fm = readFrontmatter(page);
    expect(fm.list("topics")).toEqual(["argus"]);
    expect(fm.list("applies_to")).toEqual(["homelab"]);
    expect(await onOrigin("MEMORY/pattern_first_write.md")).toBe(page);
  });

  it("keeps the topics a page already carries when it re-mirrors a changed row", async () => {
    await writeContextMirror({ type: "pattern", key: "worker/first-write", content: "v1", topics: ["homelab"] });
    const store = new FakeStore();
    store.add({ key: "worker/first-write", content: "v2 from the Worker", type: "pattern" });
    store.rows[0].updated_at = "2026-12-01T00:00:00.000Z";

    const result = await reconcileContextMirror({ service: store });

    expect(result.ok).toBe(true);
    const page = await readFile(path.join(vaultDir, "MEMORY", "pattern_first_write.md"), "utf8");
    expect(page).toContain("v2 from the Worker");
    expect(readFrontmatter(page).list("topics")).toEqual(["homelab"]);
  });

});

describe("readers", () => {
  const page = (name: string, extra = "") =>
    `---\nname: ${name}\ndescription: ${name}\ntype: fact\n${extra}---\n\nBody of ${name}.\n`;

  beforeEach(async () => {
    await seedVault({
      "MEMORY.md": FLAT_ROOT,
      "TOPICS/homelab.md": HUB,
      "MEMORY/fact_flat_one.md": page("fact_flat_one", "topics:\n  - homelab\napplies_to:\n  - homelab\n"),
      "MEMORY/fact_flat_two.md": page("fact_flat_two", "topics:\n  - homelab\napplies_to:\n  - homelab\n"),
    });
  });

  it("scopeIndex counts the scoped memories in MEMORY/, and no hub", async () => {
    const { countMemoriesForScopes } = await import("../../src/services/scopeIndex.js");
    const result = await countMemoriesForScopes(["homelab"]);
    expect(result.matched.map((m) => m.file).sort()).toEqual(["fact_flat_one.md", "fact_flat_two.md"]);
    expect(result.scanned).toBe(2);
  });

  it("the files→store reindex collects memory pages from MEMORY/ and leaves the hub and root out", async () => {
    const { collectMemoryPages } = await import("../../src/services/contextReindex.js");
    const pages = await collectMemoryPages(vaultDir);
    expect(pages?.map((p) => p.path).sort()).toEqual(["MEMORY/fact_flat_one.md", "MEMORY/fact_flat_two.md"]);
  });

  it("the incremental import reads MEMORY/ pages", async () => {
    // The import keeps its mtime state under the home directory; point that at
    // a scratch one so the test never writes the real ~/.claude.
    const scratchHome = await mkdtemp(path.join(tmpdir(), "mcp-flat-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = scratchHome;
    try {
      const { collectContextFilesToImport } = await import("../../src/services/contextImport.js");
      const result = await collectContextFilesToImport({ limit: 50 });
      expect(result.records.map((r) => r.key).sort()).toEqual(["fact_flat_one", "fact_flat_two"]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      await rm(scratchHome, { recursive: true, force: true });
    }
  });

  it("the mirror audit finds a row whose page is in MEMORY/", async () => {
    const { auditMirrorReachability } = await import("../../src/services/mirrorReachability.js");
    const rows: Memory[] = ["flat-one", "flat-two", "missing"].map((key) => ({
      id: key,
      key,
      content: "c",
      tags: [],
      type: "fact" as MemoryType,
      created_at: "2026-08-27T00:00:00.000Z",
      updated_at: "2026-08-27T00:00:00.000Z",
      content_hash: null,
      applies_to: null,
    }));
    const audit = await auditMirrorReachability({ service: { getAllMemories: async () => rows } });
    expect(audit.unreachable.map((u) => u.key)).toEqual(["missing"]);
  });
});

describe("end to end through the tool (context#316 done-when)", () => {
  it("memory_remember lands in MEMORY/ of a scratch vault, memory_recall finds it, and the scope signal sees it", async () => {
    await seedVault({ "MEMORY.md": FLAT_ROOT, "TOPICS/homelab.md": HUB, "MEMORY/.gitkeep": "", "scripts/generate_topic_hubs.py": NO_HUB_GENERATOR });
    const rows = new Map<string, Memory>();
    const service = {
      async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, appliesTo?: string[]) {
        const row: Memory = {
          id: key, key, content, tags, type: type ?? null,
          created_at: "2026-10-22T00:00:00.000Z", updated_at: "2026-10-22T00:00:00.000Z",
          content_hash: null, applies_to: appliesTo ?? null,
        };
        rows.set(key, row);
        return row;
      },
      async getMemoryByKey(key: string) {
        return rows.get(key.toLowerCase()) ?? null;
      },
      async getAllMemories() {
        return [...rows.values()];
      },
      async deleteMemory(key: string) {
        return rows.delete(key.toLowerCase());
      },
    } as never;
    const server = createServer({
      memoryService: service,
      source: "source:test",
      mirror: { write: writeContextMirror, delete: deleteContextMirror },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);

    const remembered = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "homelab/flat-probe",
        content: "A probe written through the real tool.",
        type: "fact",
        topic: ["homelab", "probes"],
        applies_to: ["homelab"],
      },
    });
    expect(remembered.isError).toBeFalsy();
    expect(JSON.stringify(remembered.content)).toContain("cairn mirror updated");

    const pagePath = path.join(vaultDir, "MEMORY", "fact_flat_probe.md");
    const page = await readFile(pagePath, "utf8");
    expect(readFrontmatter(page).list("topics")).toEqual(["homelab", "probes"]);
    expect(await onOrigin("MEMORY/fact_flat_probe.md")).toBe(page);

    const recalled = await client.callTool({ name: "memory_recall", arguments: { key: "homelab/flat-probe" } });
    expect(JSON.stringify(recalled.content)).toContain("A probe written through the real tool.");

    const signal = await countMemoriesForScopes(["homelab"]);
    expect(signal.matched.map((m) => m.file)).toEqual(["fact_flat_probe.md"]);

    const forgotten = await client.callTool({ name: "memory_forget", arguments: { key: "homelab/flat-probe" } });
    expect(forgotten.isError).toBeFalsy();
    expect(await exists(pagePath)).toBe(false);
  });
});
