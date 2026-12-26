// context#213: the memory type enum moved from v1 (user/feedback/project/reference)
// to v2 (fact/preference/pattern/decision/tension/question/methodology/reference).
// The legacy values must be rejected at every entry point — no dual acceptance —
// and the mirror file name must drop any legacy prefix a pre-v2 key still carries.
//
// Throwaway vaults and HOME per test; nothing here touches ~/cairn or a store.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerMemoryTools } from "../../src/tools/memory.js";
import { mirrorFileNameFor } from "../../src/services/contextMirror.js";
import { collectContextFilesToImport } from "../../src/services/contextImport.js";
import { reindexFromDisk } from "../../src/services/contextReindex.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

const execFileAsync = promisify(execFile);

const LEGACY_ONLY = ["user", "feedback", "project"] as const;

function stubService(upserts: Array<{ key: string; type?: MemoryType }>): MemoryService {
  const row = (key: string, type?: MemoryType): Memory => ({
    id: "id-1",
    key,
    content: "c",
    tags: [],
    type: type ?? null,
    created_at: "2026-09-30T00:00:00.000Z",
    updated_at: "2026-09-30T00:00:00.000Z",
  });
  return {
    async upsertMemory(key, _content, _tags, type) {
      upserts.push({ key, type });
      return row(key, type);
    },
    async stampSourceIfUnchanged() { return null; },
    async repointMemoryContentIfUnchanged() { return null; },
    async getMemoryByKey() {
      return null;
    },
    async searchMemories() {
      return [];
    },
    async listMemories() {
      return [];
    },
    async deleteMemory() {
      return null;
    },
    async getAllMemories() {
      return [];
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

async function connectedClient(service: MemoryService): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerMemoryTools(server, { service, source: "source:test" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

describe("memory_remember type validation (v2)", () => {
  for (const legacy of LEGACY_ONLY) {
    it(`rejects the legacy type "${legacy}" without storing anything`, async () => {
      const upserts: Array<{ key: string; type?: MemoryType }> = [];
      const client = await connectedClient(stubService(upserts));

      const result = await client.callTool({
        name: "memory_remember",
        arguments: { key: "legacy/key", content: "body", type: legacy },
      });

      expect(result.isError).toBe(true);
      expect(upserts).toEqual([]);
    });
  }

  it("accepts a v2 type", async () => {
    const upserts: Array<{ key: string; type?: MemoryType }> = [];
    const client = await connectedClient(stubService(upserts));

    const result = await client.callTool({
      name: "memory_remember",
      arguments: { key: "v2/key", content: "body", type: "pattern" },
    });

    expect(result.isError).toBeFalsy();
    expect(upserts).toEqual([{ key: "v2/key", type: "pattern" }]);
  });
});

describe("mirrorFileNameFor prefix handling (v2)", () => {
  it("replaces a legacy type prefix with the new type", () => {
    expect(mirrorFileNameFor("fact", "feedback_audit_x")).toBe("fact_audit_x.md");
    expect(mirrorFileNameFor("decision", "project_argus_state")).toBe("decision_argus_state.md");
    expect(mirrorFileNameFor("preference", "user_prefers_pnpm")).toBe("preference_prefers_pnpm.md");
  });

  it("keeps a slug that already carries its own v2 prefix", () => {
    expect(mirrorFileNameFor("pattern", "pattern_y")).toBe("pattern_y.md");
    expect(mirrorFileNameFor("reference", "reference_docs")).toBe("reference_docs.md");
  });

  it("replaces a different v2 prefix with the new type", () => {
    expect(mirrorFileNameFor("fact", "question_why")).toBe("fact_why.md");
  });

  it("prefixes an unprefixed slug", () => {
    expect(mirrorFileNameFor("fact", "worker/first-write")).toBe("fact_first_write.md");
  });
});

describe("legacy frontmatter type on disk", () => {
  let vaultDir: string;
  let homeDir: string;
  let prevVaultPath: string | undefined;
  let prevHome: string | undefined;
  let prevStateFile: string | undefined;

  function page(name: string, type: string): string {
    return `---\nname: ${name}\ndescription: fixture\ntype: ${type}\n---\n\nBody text.\n`;
  }

  async function writePage(rel: string, contents: string): Promise<void> {
    const full = path.join(vaultDir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents, "utf8");
  }

  beforeEach(async () => {
    vaultDir = await mkdtemp(path.join(tmpdir(), "typev2-vault-"));
    homeDir = await mkdtemp(path.join(tmpdir(), "typev2-home-"));
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: vaultDir });
    prevVaultPath = process.env.CAIRN_VAULT_PATH;
    prevHome = process.env.HOME;
    prevStateFile = process.env.CAIRN_RECONCILE_STATE_FILE;
    process.env.CAIRN_VAULT_PATH = vaultDir;
    process.env.HOME = homeDir;
    delete process.env.CAIRN_RECONCILE_STATE_FILE;

    await writePage("MEMORY/fact_current.md", page("fact_current", "fact"));
    await writePage("MEMORY/feedback_old.md", page("feedback_old", "feedback"));
    await writePage("MEMORY/user_old.md", page("user_old", "user"));
    await writePage("MEMORY/project_old.md", page("project_old", "project"));
  });

  afterEach(async () => {
    if (prevVaultPath === undefined) delete process.env.CAIRN_VAULT_PATH;
    else process.env.CAIRN_VAULT_PATH = prevVaultPath;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevStateFile === undefined) delete process.env.CAIRN_RECONCILE_STATE_FILE;
    else process.env.CAIRN_RECONCILE_STATE_FILE = prevStateFile;
    await rm(vaultDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });

  it("contextImport skips a page whose type is a legacy value", async () => {
    const result = await collectContextFilesToImport();

    expect(result.records.map((r) => r.key)).toEqual(["fact_current"]);
    expect(result.skipped.map((p) => path.basename(p)).sort()).toEqual([
      "feedback_old.md",
      "project_old.md",
      "user_old.md",
    ]);
  });

  it("reindex does not classify a page whose type is a legacy value", async () => {
    const upserted: string[] = [];
    const store = {
      async getAllMemories(): Promise<Memory[]> {
        return [];
      },
      async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType): Promise<Memory> {
        upserted.push(key);
        return {
          id: key,
          key,
          content,
          tags,
          type: type ?? null,
          created_at: "2026-09-30T00:00:00.000Z",
          updated_at: "2026-09-30T00:00:00.000Z",
        };
      },
      async deleteMemory() {
        return null;
      },
    };

    const result = await reindexFromDisk({ store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.classified).toBe(1);
    expect(upserted).toEqual(["fact_current"]);
  });
});
