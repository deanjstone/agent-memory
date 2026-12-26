// memory_forget's mirror half (argus#376), end to end through publish-then-reveal
// (ADR-007): the page must leave origin/main AND the live
// checkout, verification must look where the delete actually happened, and the
// result must use memory_remember's mirror_status vocabulary — never a "failed"
// after a successful publish, never a deleted store row with its page left behind.
//
// Real git against a local bare origin, never ~/cairn.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { deleteContextMirror, writeContextMirror } from "../../src/services/contextMirror.js";
import { mirrorStatusOf } from "../../src/services/mirrorStatus.js";
import { registerMemoryTools } from "../../src/tools/memory.js";
import { hashMemoryBody } from "../../src/utils/contentHash.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

const execFileAsync = promisify(execFile);

let vaultDir: string;
let remoteDir: string;
let prevVaultPath: string | undefined;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

// What origin/main holds at `rel`, or null when the path is absent there.
async function onOrigin(rel: string): Promise<string | null> {
  return execFileAsync("git", ["show", `main:${rel}`], { cwd: remoteDir }).then(
    ({ stdout }) => stdout,
    () => null
  );
}

async function live(rel: string): Promise<string | null> {
  return readFile(path.join(vaultDir, rel), "utf8").catch(() => null);
}

function page(name: string, type: string, body: string): string {
  return `---\nname: ${name}\ndescription: fixture\ntype: ${type}\n---\n\n${body}\n`;
}

// A memory already in MEMORY/, committed and on origin.
async function seedFiled(fileName: string, frontmatterName: string, body: string, type = "fact"): Promise<void> {
  await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
  await writeFile(path.join(vaultDir, "MEMORY", fileName), page(frontmatterName, type, body));
  await writeFile(path.join(vaultDir, "MEMORY", "fact_keep.md"), page("fact_keep", "fact", "Stays."));
  await git(vaultDir, ["add", "-A"]);
  await git(vaultDir, ["commit", "-q", "-m", `seed ${fileName}`]);
  await git(vaultDir, ["push", "-q", "origin", "main"]);
}

async function expectLiveAtOrigin(): Promise<void> {
  expect(await git(vaultDir, ["status", "--porcelain"])).toBe("");
  expect(await git(vaultDir, ["rev-parse", "HEAD"])).toBe(await git(remoteDir, ["rev-parse", "main"]));
}

beforeEach(async () => {
  vaultDir = await mkdtemp(path.join(tmpdir(), "forget-vault-"));
  remoteDir = await mkdtemp(path.join(tmpdir(), "forget-remote-"));

  await git(remoteDir, ["init", "--bare", "-q", "-b", "main"]);
  await git(vaultDir, ["init", "-q", "-b", "main"]);
  await git(vaultDir, ["config", "user.email", "test@example.com"]);
  await git(vaultDir, ["config", "user.name", "Test"]);
  await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n");
  await git(vaultDir, ["add", "-A"]);
  await git(vaultDir, ["commit", "-q", "-m", "init"]);
  await git(vaultDir, ["remote", "add", "origin", remoteDir]);
  await git(vaultDir, ["push", "-q", "-u", "origin", "main"]);

  prevVaultPath = process.env.CAIRN_VAULT_PATH;
  process.env.CAIRN_VAULT_PATH = vaultDir;
});

afterEach(async () => {
  if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
  else process.env.CAIRN_VAULT_PATH = prevVaultPath;
  for (const dir of [vaultDir, remoteDir]) await rm(dir, { recursive: true, force: true });
});

describe("deleteContextMirror through publish-then-reveal", () => {
  it("removes a page from origin/main and the live vault, leaving its neighbours", async () => {
    await seedFiled("fact_route_matcher.md", "fact_route_matcher", "Body.");

    const result = await deleteContextMirror({ type: "fact", key: "route-matcher" });

    expect(result).toEqual({ ok: true });
    for (const read of [onOrigin, live]) {
      expect(await read("MEMORY/fact_route_matcher.md")).toBeNull();
      expect(await read("MEMORY/fact_keep.md")).not.toBeNull();
    }
    await expectLiveAtOrigin();
  });

  // The issue's three cases: a page migrated with the store key as its `name`
  // (project_sample_server.md carried `name: project-sample-server`). The write
  // path has resolved it by key since #386; the delete path looked only for the
  // derived name, found nothing, skipped the delete and then reported the file
  // at the derived path as "still exists after delete".
  it("deletes a page whose frontmatter name is the store key rather than the derived name", async () => {
    await seedFiled("fact_route_matcher.md", "route-matcher", "Body.");

    const result = await deleteContextMirror({ type: "fact", key: "route-matcher" });

    expect(result).toEqual({ ok: true });
    expect(await onOrigin("MEMORY/fact_route_matcher.md")).toBeNull();
    expect(await live("MEMORY/fact_route_matcher.md")).toBeNull();
    await expectLiveAtOrigin();
  });

  it("removes a memory that memory_remember just wrote", async () => {
    const write = await writeContextMirror({ type: "pattern", key: "test/just-written", content: "Fresh." });
    expect(write).toEqual({ ok: true });
    expect(await onOrigin("MEMORY/pattern_just_written.md")).not.toBeNull();

    const result = await deleteContextMirror({ type: "pattern", key: "test/just-written" });

    expect(result).toEqual({ ok: true });
    expect(await onOrigin("MEMORY/pattern_just_written.md")).toBeNull();
    expect(await live("MEMORY/pattern_just_written.md")).toBeNull();
    await expectLiveAtOrigin();
  });

  it("treats a page that never existed as already forgotten, and publishes nothing", async () => {
    const before = await git(remoteDir, ["rev-parse", "main"]);

    const result = await deleteContextMirror({ type: "fact", key: "never-written" });

    expect(result).toEqual({ ok: true });
    expect(await git(remoteDir, ["rev-parse", "main"])).toBe(before);
  });

  // The other half of the issue's comments: a page at the derived path that
  // claims some other name is another memory's page, not this one's.
  it("refuses a page at the derived path that claims a different name, and publishes nothing", async () => {
    await seedFiled("fact_route_matcher.md", "fact_something_else", "Someone else's.");
    const before = await git(remoteDir, ["rev-parse", "main"]);

    const result = await deleteContextMirror({ type: "fact", key: "route-matcher" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/refusing to delete/i);
    expect(await git(remoteDir, ["rev-parse", "main"])).toBe(before);
    expect(await live("MEMORY/fact_route_matcher.md")).not.toBeNull();
  });

  it("refuses when the page body does not hash to the forgotten row's content_hash", async () => {
    await seedFiled("fact_sample_server.md", "fact_sample_server", "The survivor's body.");
    const before = await git(remoteDir, ["rev-parse", "main"]);

    const result = await deleteContextMirror({
      type: "fact",
      key: "sample-server",
      expectedHash: await hashMemoryBody("The duplicate's older body."),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/refusing to delete/i);
    expect(await git(remoteDir, ["rev-parse", "main"])).toBe(before);
    expect(await live("MEMORY/fact_sample_server.md")).not.toBeNull();
  });

  it("deletes when the page body hashes to the forgotten row's content_hash", async () => {
    await seedFiled("fact_sample_server.md", "fact_sample_server", "Matching body.");

    const result = await deleteContextMirror({
      type: "fact",
      key: "sample-server",
      expectedHash: await hashMemoryBody("Matching body."),
    });

    expect(result).toEqual({ ok: true });
    expect(await onOrigin("MEMORY/fact_sample_server.md")).toBeNull();
  });

  it("reports a published delete whose reveal was blocked as published-not-revealed, not failed", async () => {
    await seedFiled("fact_route_matcher.md", "fact_route_matcher", "Body.");
    // A hand edit to the page the delete removes: the fast-forward must refuse.
    await writeFile(path.join(vaultDir, "MEMORY", "fact_route_matcher.md"), "hand edit\n");

    const result = await deleteContextMirror({ type: "fact", key: "route-matcher" });

    expect(mirrorStatusOf(result)).toBe("published-not-revealed");
    expect(await onOrigin("MEMORY/fact_route_matcher.md")).toBeNull();
    expect(await live("MEMORY/fact_route_matcher.md")).toBe("hand edit\n");
  });
});

describe("memory_forget tool", () => {
  type Row = Pick<Memory, "key" | "type" | "content_hash">;

  function service(rows: Row[], deleted: string[]): MemoryService {
    const full = (r: Row): Memory => ({
      id: `id-${r.key}`,
      key: r.key,
      content: "c",
      tags: [],
      type: r.type,
      content_hash: r.content_hash ?? null,
      created_at: "2026-10-08T00:00:00.000Z",
      updated_at: "2026-10-08T00:00:00.000Z",
    });
    const liveRows = () => rows.filter((r) => !deleted.includes(r.key));
    return {
      async upsertMemory() {
        throw new Error("not used");
      },
      async stampSourceIfUnchanged() { return null; },
      async repointMemoryContentIfUnchanged() { return null; },
      async getMemoryByKey(key) {
        const r = liveRows().find((row) => row.key === key.toLowerCase());
        return r ? full(r) : null;
      },
      async searchMemories() {
        return [];
      },
      async listMemories() {
        return [];
      },
      async deleteMemory(key) {
        const r = liveRows().find((row) => row.key === key.toLowerCase());
        if (!r) return null;
        deleted.push(r.key);
        return { key: r.key, type: r.type };
      },
      async getAllMemories() {
        return liveRows().map(full);
      },
      async getTombstonedMemories() {
        return [];
      },
      async logRecallEvents() {},
      async queryRecallEvents() {
        return [];
      },
    };
  }

  async function forget(svc: MemoryService, key: string) {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerMemoryTools(server, {
      service: svc,
      mirror: { write: writeContextMirror, delete: deleteContextMirror },
      source: "source:test",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    const result = await client.callTool({ name: "memory_forget", arguments: { key } });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { result, text, status: (result.structuredContent as { mirror_status?: string } | undefined)?.mirror_status };
  }

  it("reports mirror_status written after the page leaves origin and the live vault", async () => {
    await seedFiled("fact_route_matcher.md", "route-matcher", "Body.");
    const deleted: string[] = [];

    const { result, text, status } = await forget(
      service([{ key: "route-matcher", type: "fact" as MemoryType }], deleted),
      "route-matcher"
    );

    expect(result.isError).toBeFalsy();
    expect(status).toBe("written");
    expect(text).toMatch(/^Deleted memory: "route-matcher"/);
    expect(deleted).toEqual(["route-matcher"]);
    expect(await live("MEMORY/fact_route_matcher.md")).toBeNull();
  });

  it("reports published-not-revealed, not failed, when only the live fast-forward was refused", async () => {
    await seedFiled("fact_route_matcher.md", "fact_route_matcher", "Body.");
    await writeFile(path.join(vaultDir, "MEMORY", "fact_route_matcher.md"), "hand edit\n");
    const deleted: string[] = [];

    const { result, text, status } = await forget(
      service([{ key: "route-matcher", type: "fact" as MemoryType }], deleted),
      "route-matcher"
    );

    expect(result.isError).toBeFalsy();
    expect(status).toBe("published-not-revealed");
    expect(text).not.toMatch(/failed/i);
    expect(deleted).toEqual(["route-matcher"]);
  });

  it("keeps the store row and reports failed when the mirror delete is refused", async () => {
    await seedFiled("fact_sample_server.md", "fact_sample_server", "Survivor body.");
    const deleted: string[] = [];

    const { result, text, status } = await forget(
      service(
        [{ key: "sample-server", type: "fact" as MemoryType, content_hash: await hashMemoryBody("Older body.") }],
        deleted
      ),
      "sample-server"
    );

    expect(result.isError).toBe(true);
    expect(status).toBe("failed");
    expect(text).not.toMatch(/^Deleted memory/);
    expect(deleted).toEqual([]);
    expect(await live("MEMORY/fact_sample_server.md")).not.toBeNull();
  });

  // Comment 1 on the issue: reference-example and reference_example both mirror to
  // reference_example.md, which belongs to whichever was written last. Forgetting
  // either through this tool must not delete a page another live row maps to.
  it("refuses to forget a key whose mirror file another live key also maps to", async () => {
    await seedFiled("reference_example.md", "reference_example", "Survivor.", "reference");
    const deleted: string[] = [];

    const { result, text, status } = await forget(
      service(
        [
          { key: "reference-example", type: "reference" as MemoryType },
          { key: "reference_example", type: "reference" as MemoryType },
        ],
        deleted
      ),
      "reference-example"
    );

    expect(result.isError).toBe(true);
    expect(status).toBe("failed");
    expect(text).toMatch(/reference_example/);
    expect(deleted).toEqual([]);
    expect(await live("MEMORY/reference_example.md")).not.toBeNull();
  });

  it("still reports not found for an unknown key", async () => {
    const { text } = await forget(service([], []), "nope");
    expect(text).toBe('No memory found for key: "nope"');
  });
});
