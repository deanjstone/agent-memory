// context#360: a memory body over the vault's 5 KB cap is cut to a summary on
// the mirror and the full page is archived, so the write that lands on main
// never trips the vault lint's `size-cap` (the shape context#358 gave the 97
// memories that were already over). The store keeps the full body. Same
// harness as flatLayout.test.ts: a throwaway vault with a local bare origin.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { deleteContextMirror, stageMirrorWrite, writeContextMirror } from "../../src/services/contextMirror.js";
import { reconcileContextMirror } from "../../src/services/contextReconciler.js";
import { mirrorStatusOf } from "../../src/services/mirrorStatus.js";
import { hashMemoryBody } from "../../src/utils/contentHash.js";
import { readFrontmatter } from "../../src/utils/frontmatter.js";
import type { Memory, MemoryType, TombstonedMemory } from "../../src/types.js";

const execFileAsync = promisify(execFile);
const CAP = 5120;

let vaultDir: string;
let remoteDir: string;
let stateDir: string;
const saved: Record<string, string | undefined> = {};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false
  );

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

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

// A body of `paragraphs` paragraphs, each ~100 bytes, so it is clearly over the cap.
const longBody = (paragraphs = 80, word = "paragraph") =>
  Array.from({ length: paragraphs }, (_, i) => `${word} ${String(i).padStart(3, "0")} ${"x".repeat(80)}.`).join("\n\n");

const MEMORY_FILE = "MEMORY/fact_one.md";
const ARCHIVE_FILE = "ARCHIVE/memory/fact_one.md";
const POINTER = `Full page: \`${ARCHIVE_FILE}\``;

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-oversize-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "mcp-oversize-remote-"));
  stateDir = await mkdtemp(path.join(tmpdir(), "mcp-oversize-state-"));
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
  await seedVault({ "MEMORY.md": "# Memory Index\n", "TOPICS/homelab.md": "---\nname: homelab\ntype: topic\n---\n# Homelab\n", "MEMORY/.gitkeep": "", "scripts/generate_topic_hubs.py": "#!/usr/bin/env python3\n" });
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

const write = (content: string, extra: Record<string, unknown> = {}) =>
  writeContextMirror({
    type: "fact",
    key: "big/one",
    content,
    description: "A big memory",
    topics: ["homelab"],
    ...extra,
  });

describe("write-time size check: a memory between 4 KB and 5 KB", () => {
  it("writes the whole body to the mirror and archives nothing", async () => {
    const body = longBody(48);
    expect(bytes(body)).toBeGreaterThan(4096);
    expect(bytes(body)).toBeLessThan(CAP);

    const result = await write(body);

    expect(result).toEqual({ ok: true });
    const page = await readFile(path.join(vaultDir, MEMORY_FILE), "utf8");
    expect(bytes(page)).toBeLessThanOrEqual(CAP);
    expect(readFrontmatter(page).body.trim()).toBe(body.trim());
    expect(await exists(path.join(vaultDir, ARCHIVE_FILE))).toBe(false);
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
  });
});

describe("write-time size check: a memory over 5 KB", () => {
  it("lands a summary under the cap on main and archives the full page beside it", async () => {
    const body = longBody(54);
    expect(bytes(body)).toBeGreaterThan(CAP);

    const result = await write(body);

    expect(result).toEqual({ ok: true, archived: ARCHIVE_FILE });
    expect(mirrorStatusOf(result)).toBe("written");
    const page = await readFile(path.join(vaultDir, MEMORY_FILE), "utf8");
    expect(bytes(page)).toBeLessThanOrEqual(CAP);
    expect(page.endsWith(`${POINTER}\n`)).toBe(true);
    const fm = readFrontmatter(page);
    expect(fm.scalar("name")).toBe("fact_one");
    expect(fm.list("topics")).toEqual(["homelab"]);
    expect(page).toContain("paragraph 000");

    const archived = await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8");
    const archive = readFrontmatter(archived);
    expect(archive.scalar("name")).toBe("fact_one_full");
    expect(archive.scalar("superseded_by")).toBe("fact_one");
    expect(archive.scalar("type")).toBe("fact");
    expect(archived).not.toMatch(/^topics:/m);
    expect(archive.body.trim()).toBe(body.trim());

    expect(await onOrigin(MEMORY_FILE)).toBe(page);
    expect(await onOrigin(ARCHIVE_FILE)).toBe(archived);
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
  });

  it("is one commit holding both files", async () => {
    const before = Number((await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim());
    await write(longBody());
    expect(Number((await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim())).toBe(before + 1);
    const files = (await git(vaultDir, ["show", "--name-only", "--format=", "HEAD"])).trim().split("\n").sort();
    expect(files).toEqual([ARCHIVE_FILE, MEMORY_FILE]);
  });

  it("cuts at a paragraph boundary, never mid-paragraph", async () => {
    await write(longBody());
    const page = await readFile(path.join(vaultDir, MEMORY_FILE), "utf8");
    const summary = readFrontmatter(page).body.replace(POINTER, "").trim();
    for (const paragraph of summary.split("\n\n")) expect(paragraph).toMatch(/^paragraph \d{3} x{80}\.$/);
  });

  it("cuts multi-byte text on a character boundary and stays under the cap in bytes", async () => {
    const body = Array.from({ length: 400 }, (_, i) => `日本語のメモ ${i} 🚀🚀🚀`).join("");
    expect(bytes(body)).toBeGreaterThan(CAP);

    await write(body);

    const page = await readFile(path.join(vaultDir, MEMORY_FILE), "utf8");
    expect(bytes(page)).toBeLessThanOrEqual(CAP);
    expect(page).not.toContain("�");
    expect((await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).includes(body.trim())).toBe(true);
  });

  it("does not leave a code fence open in the summary", async () => {
    const body = `Intro paragraph.\n\n\`\`\`bash\n${Array.from({ length: 400 }, (_, i) => `echo line ${i}`).join("\n")}\n\`\`\`\n\nAfter.`;
    expect(bytes(body)).toBeGreaterThan(CAP);
    await write(body);
    const summary = readFrontmatter(await readFile(path.join(vaultDir, MEMORY_FILE), "utf8")).body;
    expect((summary.match(/^```/gm) ?? []).length % 2).toBe(0);
  });

  it("is idempotent: the same oversize write twice commits once", async () => {
    await write(longBody());
    const before = (await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim();
    await write(longBody(), { reason: "again" });
    expect((await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim()).toBe(before);
  });

  it("rewrites the archive when an oversize memory changes to another oversize body", async () => {
    await write(longBody(80, "first"));
    await write(longBody(80, "second"), { reason: "edit" });
    expect(await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).toContain("second 079");
    expect(await readFile(path.join(vaultDir, MEMORY_FILE), "utf8")).toContain("second 000");
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
  });

  it("keeps the archive when an update fits under the cap again, since its full text is not in the body written (179)", async () => {
    const full = longBody();
    await write(full);
    await write("Short again.", { reason: "trimmed" });

    const page = await readFile(path.join(vaultDir, MEMORY_FILE), "utf8");
    expect(readFrontmatter(page).body.trim()).toBe("Short again.");
    expect(readFrontmatter(await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).body.trim()).toBe(full.trim());
    expect(await onOrigin(ARCHIVE_FILE)).not.toBeNull();
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
  });

  it("removes the archive with the memory on forget", async () => {
    await write(longBody());
    const result = await deleteContextMirror({ type: "fact", key: "big/one" });

    expect(result.ok).toBe(true);
    expect(await exists(path.join(vaultDir, MEMORY_FILE))).toBe(false);
    expect(await exists(path.join(vaultDir, ARCHIVE_FILE))).toBe(false);
    expect(await onOrigin(ARCHIVE_FILE)).toBeNull();
    expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
  });
});

describe("write-time size check: pages context#358 already archived", () => {
  it("keeps a curated summary when the same full body is written again, and updates its frontmatter", async () => {
    const body = longBody();
    const curated = `---\nname: fact_one\ndescription: "A big memory"\ntype: fact\ntopics:\n  - homelab\n---\n\nA hand-written summary.\n\n${POINTER}\n`;
    const archive = `---\nname: fact_one_full\ndescription: "A big memory"\ntype: fact\nsuperseded_by: fact_one\n---\n\n${body}\n`;
    await seedVault({ [MEMORY_FILE]: curated, [ARCHIVE_FILE]: archive });
    const before = (await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim();

    await write(body, { reason: "resync" });
    expect((await git(vaultDir, ["rev-list", "--count", "HEAD"])).trim()).toBe(before);
    expect(await readFile(path.join(vaultDir, MEMORY_FILE), "utf8")).toBe(curated);
    expect(await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).toBe(archive);

    await write(body, { reason: "retopic", topics: ["homelab", "ci-runners"] });
    const page = await readFile(path.join(vaultDir, MEMORY_FILE), "utf8");
    expect(readFrontmatter(page).list("topics")).toEqual(["homelab", "ci-runners"]);
    expect(page).toContain("A hand-written summary.");
    expect(await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).toBe(archive);
  });

  it("keeps the archive when the store body fits but is condensed, since the archive holds the only full text", async () => {
    const body = longBody();
    const archive = `---\nname: fact_one_full\ndescription: "A big memory"\ntype: fact\nsuperseded_by: fact_one\n---\n\n${body}\n`;
    const condensed = `---\nname: fact_one\ndescription: "A big memory"\ntype: fact\ntopics:\n  - homelab\n---\n\nA condensed body.\n\n${POINTER}\n`;
    await seedVault({ [MEMORY_FILE]: condensed, [ARCHIVE_FILE]: archive });

    const result = await write("A condensed body.", { reason: "resync" });

    expect(result.ok).toBe(true);
    expect(await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).toBe(archive);
    expect(await exists(path.join(vaultDir, ARCHIVE_FILE))).toBe(true);
  });

  it("removes the archive when the body being written is the full text and fits", async () => {
    const fullText = "The whole memory, short enough to fit.";
    const archive = `---\nname: fact_one_full\ndescription: "A big memory"\ntype: fact\nsuperseded_by: fact_one\n---\n\n${fullText}\n`;
    await seedVault({ [MEMORY_FILE]: `---\nname: fact_one\ndescription: "A big memory"\ntype: fact\ntopics:\n  - homelab\n---\n\n${fullText}\n`, [ARCHIVE_FILE]: archive });

    const result = await write(fullText, { reason: "resync" });

    expect(result).toEqual({ ok: true });
    expect(await exists(path.join(vaultDir, ARCHIVE_FILE))).toBe(false);
  });
});

describe("write-time size check: the cap itself", () => {
  // Frontmatter is part of the file the lint measures, so find the body length that makes the file exactly 5120 B.
  async function fileBytesFor(content: string): Promise<number> {
    await write(content);
    return bytes(await readFile(path.join(vaultDir, MEMORY_FILE), "utf8"));
  }

  it("leaves a file of exactly 5120 B alone and archives one byte over", async () => {
    const probe = await fileBytesFor("x");
    const exact = "x".repeat(1 + CAP - probe);
    await write(exact, { reason: "grow" });
    expect(bytes(await readFile(path.join(vaultDir, MEMORY_FILE), "utf8"))).toBe(CAP);
    expect(await exists(path.join(vaultDir, ARCHIVE_FILE))).toBe(false);

    await write(`${exact}x`, { reason: "grow by one" });
    expect(bytes(await readFile(path.join(vaultDir, MEMORY_FILE), "utf8"))).toBeLessThanOrEqual(CAP);
    expect(await exists(path.join(vaultDir, ARCHIVE_FILE))).toBe(true);
  });
});

describe("write-time size check: the store and the divergence guard", () => {
  it("treats the archived full body as the mirrored body, so a summary is not 'diverged'", async () => {
    const body = longBody();
    await write(body);
    const storeHash = await hashMemoryBody(body);

    const staged = await stageMirrorWrite({
      type: "fact",
      key: "big/one",
      content: longBody(80, "next"),
      topics: ["homelab"],
      expectedBodyHash: storeHash,
    });

    expect(staged.conflicted).toBeUndefined();
    expect(staged.changed).toBe(true);
  });

  it("still refuses when the archived page itself was hand-edited", async () => {
    const body = longBody();
    await write(body);
    const archivePath = path.join(vaultDir, ARCHIVE_FILE);
    await writeFile(archivePath, `${await readFile(archivePath, "utf8")}\nA hand edit.\n`);

    const staged = await stageMirrorWrite({
      type: "fact",
      key: "big/one",
      content: longBody(80, "next"),
      topics: ["homelab"],
      expectedBodyHash: await hashMemoryBody(body),
    });

    expect(staged.diverged).toBe(true);
  });

  it("lets the reconciler delete an oversize memory's mirror when the tombstone hash is the full body's", async () => {
    const body = longBody();
    await write(body);
    const { stageMirrorDelete } = await import("../../src/services/contextMirror.js");

    const staged = await stageMirrorDelete({ type: "fact", key: "big/one", expectedHash: await hashMemoryBody(body) });

    expect(staged.refused).toBeUndefined();
    expect(await exists(path.join(vaultDir, ARCHIVE_FILE))).toBe(false);
  });

  class FakeStore {
    rows: Memory[] = [];
    async getTombstonedMemories(): Promise<TombstonedMemory[]> {
      return [];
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
    // The reconciler stamps a default source tag on a row that has none.
    async upsertMemory(key: string, _content: string, tags: string[]): Promise<Memory> {
      const row = this.rows.find((r) => r.key === key) as Memory;
      row.tags = tags;
      return row;
    }
  }

  it("the reconciler mirrors an oversize Worker-written row the same way, and a second pass changes nothing", async () => {
    const body = longBody();
    const store = new FakeStore();
    store.rows.push({
      id: "id-1",
      key: "big/one",
      content: body,
      tags: [],
      type: "fact" as MemoryType,
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
      content_hash: await hashMemoryBody(body),
      applies_to: null,
    });

    const first = await reconcileContextMirror({ service: store });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (!first.ok) return;
    expect(first.written).toBe(1);
    expect(bytes(await readFile(path.join(vaultDir, MEMORY_FILE), "utf8"))).toBeLessThanOrEqual(CAP);
    expect(readFrontmatter(await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).body.trim()).toBe(body.trim());
    expect(await onOrigin(ARCHIVE_FILE)).not.toBeNull();

    store.rows[0].updated_at = "2026-10-02T00:00:00.000Z";
    const second = await reconcileContextMirror({ service: store });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.written).toBe(0);
    expect(second.diverged ?? []).toEqual([]);
    expect(second.conflicts).toEqual([]);
  });

  it("keeps the archive when the store row is condensed, and the commit subject counts zero archive removals", async () => {
    const body = longBody();
    const store = new FakeStore();
    store.rows.push({
      id: "id-1",
      key: "big/one",
      content: body,
      tags: [],
      type: "fact" as MemoryType,
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
      content_hash: await hashMemoryBody(body),
      applies_to: null,
    });
    const first = await reconcileContextMirror({ service: store });
    expect(first.ok, JSON.stringify(first)).toBe(true);

    const condensed = "A condensed body that fits.";
    store.rows[0].content = condensed;
    store.rows[0].content_hash = await hashMemoryBody(condensed);
    store.rows[0].updated_at = "2026-10-02T00:00:00.000Z";
    const second = await reconcileContextMirror({ service: store });

    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(await readFile(path.join(vaultDir, ARCHIVE_FILE), "utf8")).toContain(body.trim());
    expect(await git(vaultDir, ["log", "-1", "--format=%s"])).toContain("0 archive removal(s)");
  });
});

describe("write-time size check: memory_remember", () => {
  function fakeService() {
    const rows = new Map<string, Memory>();
    return {
      rows,
      async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType) {
        const row: Memory = {
          id: `id-${key}`,
          key,
          content,
          tags,
          type: type ?? null,
          created_at: "2026-10-01T00:00:00.000Z",
          updated_at: "2026-10-01T01:00:00.000Z",
          content_hash: null,
          applies_to: null,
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
    };
  }

  async function connect(service: ReturnType<typeof fakeService>) {
    const server = createServer({
      memoryService: service as never,
      source: "source:test",
      mirror: { write: writeContextMirror, delete: deleteContextMirror },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);
    return client;
  }

  it("stores the full body, reports mirror_status written, and says the page was archived", async () => {
    const service = fakeService();
    const client = await connect(service);
    const body = longBody();

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "big/one", content: body, type: "fact", topic: "homelab" },
    });

    expect(result.isError).toBeFalsy();
    // Store holds the full body (with the memory-mcp#119 ## Links section appended), never truncated.
    expect(service.rows.get("big/one")?.content).toContain(body);
    expect((result.structuredContent as { mirror_status: string }).mirror_status).toBe("written");
    const text = (result.content as { text: string }[])[0].text;
    expect(text).toContain("cairn mirror updated");
    expect(text).toContain(ARCHIVE_FILE);
  });

  it("returns exactly what it returned before for a memory under the cap", async () => {
    const client = await connect(fakeService());
    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "big/one", content: "Short.", type: "fact", topic: "homelab" },
    });
    const text = (result.content as { text: string }[])[0].text;
    expect(text).toMatch(/^Stored: \*\*big\/one\*\* \(id: id-big\/one, updated: [^)]+\) \(cairn mirror updated\)$/);
  });
});
