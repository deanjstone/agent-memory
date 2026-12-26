// memory-mcp#117: memory_remember accepts only topics on the vault's closed
// topic list (docs/memory-topic-list.md). Unknown topics get a clear error
// naming the closest valid ones, nothing is written, and no stub hub is created.
// Reconciler and mirror writes of existing memories with old topics keep working
// until the re-tag is done.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { writeContextMirror } from "../../src/services/contextMirror.js";
import { loadVaultTopicList } from "../../src/services/topicList.js";
import {
  CAIRN_TOPIC_LIST_FILE,
  closestValidTopics,
  parseClosedTopicList,
  unknownTopicsError,
} from "../../src/utils/closedTopics.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd })).stdout;

// Invented test data shaped like the vault's docs/memory-topic-list.md.
const SAMPLE_TOPIC_LIST_MD = `# Closed memory topic list

## Rules

- A memory's \`topics:\` names topics from this list only.

## Topics (7: 3 areas, 4 leaves)

| Topic | Parent | Description | Open this when |
|---|---|---|---|
| \`systems\` | (area) | Hosts, services and network paths. | a host or network path misbehaves |
| \`tooling\` | (area) | Build, CI, tests, shell and secrets. | a build, test or tool command fails |
| \`vault-area\` | (area) | Memory store and vault structure. | you touch memory or the vault |
| \`homelab-services\` | \`systems\` | Homelab services, timers and host setup. | you change a homelab service or timer |
| \`ci-and-testing\` | \`tooling\` | CI workflows, self-hosted runners and test suites. | a CI run is red or a test fails |
| \`secrets-and-auth\` | \`tooling\` | Bitwarden, tokens and access credentials. | you need a secret or token |
| \`memory-mcp\` | \`vault-area\` | The memory-mcp server: remember, recall and search. | you store or recall a memory |

## Hub mapping

| Hub | Memories | Maps to |
|---|---:|---|
| \`legacy-hub\` | 10 | \`ci-and-testing\` |
| \`unsorted\` | 99 | re-tag each memory |

## Roll-up by topic

| Topic | Hubs | Memories |
|---|---:|---:|
| \`legacy-rollup\` | 1 | 10 |
`;

describe("parseClosedTopicList", () => {
  it("extracts only the topics in the ## Topics table, ignoring Hub mapping and Roll-up", () => {
    const topics = parseClosedTopicList(SAMPLE_TOPIC_LIST_MD);
    expect(topics.map((t) => t.slug)).toEqual([
      "systems",
      "tooling",
      "vault-area",
      "homelab-services",
      "ci-and-testing",
      "secrets-and-auth",
      "memory-mcp",
    ]);
    expect(topics[0]).toEqual({
      slug: "systems",
      parent: null,
      description: "Hosts, services and network paths.",
      openWhen: "a host or network path misbehaves",
    });
    expect(topics[3]).toEqual({
      slug: "homelab-services",
      parent: "systems",
      description: "Homelab services, timers and host setup.",
      openWhen: "you change a homelab service or timer",
    });
    expect(topics.map((t) => t.slug)).not.toContain("legacy-hub");
    expect(topics.map((t) => t.slug)).not.toContain("unsorted");
    expect(topics.map((t) => t.slug)).not.toContain("legacy-rollup");
  });

  it("returns an empty list when no ## Topics table is present", () => {
    expect(parseClosedTopicList("# Nothing here\n\nNo table.\n")).toEqual([]);
  });
});

describe("closestValidTopics and unknownTopicsError", () => {
  const topics = parseClosedTopicList(SAMPLE_TOPIC_LIST_MD);

  it("ranks prefix/substring matches first", () => {
    expect(closestValidTopics("homelab", topics)[0]).toBe("homelab-services");
  });

  it("ranks token-overlap and description matches highly", () => {
    expect(closestValidTopics("ci-runners", topics)[0]).toBe("ci-and-testing");
    expect(closestValidTopics("bitwarden", topics)[0]).toBe("secrets-and-auth");
  });

  it("catches typos via edit distance", () => {
    expect(closestValidTopics("memry-mcp", topics)[0]).toBe("memory-mcp");
  });

  it("returns null when every requested topic is on the closed list", () => {
    expect(unknownTopicsError(["homelab-services", "ci-and-testing"], topics)).toBeNull();
  });

  it("returns a clear error naming the unknown topic and closest valid ones", () => {
    const err = unknownTopicsError(["homelab"], topics);
    expect(err).not.toBeNull();
    expect(err).toContain("homelab");
    expect(err).toContain("homelab-services");
    expect(err).toContain(CAIRN_TOPIC_LIST_FILE);
    expect(err).toContain("Nothing was written");
  });

  it("reports every unknown topic when several are invalid", () => {
    const err = unknownTopicsError(["homelab-services", "ci-runners", "memry-mcp"], topics);
    expect(err).not.toBeNull();
    expect(err).toContain("ci-runners");
    expect(err).toContain("ci-and-testing");
    expect(err).toContain("memry-mcp");
    expect(err).toContain("memory-mcp");
    expect(err).not.toContain('"homelab-services"');
  });
});

describe("loadVaultTopicList and memory_remember integration (memory-mcp#117)", () => {
  let vaultDir: string;
  let remoteDir: string;
  let prevVault: string | undefined;

  const FAKE_GENERATOR = `#!/usr/bin/env python3
import re, sys
from pathlib import Path
root = Path(sys.argv[sys.argv.index("--root") + 1])
hubs = root / "TOPICS"
hubs.mkdir(exist_ok=True)
for page in sorted((root / "MEMORY").glob("*.md")):
    text = page.read_text()
    block = re.search(r"^topics:\\n((?:  - .*\\n)+)", text, re.M)
    for line in (block.group(1).splitlines() if block else []):
        slug = line.strip()[2:]
        (hubs / f"{slug}.md").write_text(f"---\\ntype: topic\\n---\\n# {slug}\\n")
`;

  function fakeService(initial: Memory[] = []) {
    const rows = new Map<string, Memory>(initial.map((m) => [m.key.toLowerCase(), m]));
    const upserts: Array<{ key: string; topics?: string[] }> = [];
    const service = {
      async upsertMemory(
        key: string,
        content: string,
        tags: string[],
        type?: MemoryType,
        appliesTo?: string[],
        topics?: string[]
      ) {
        upserts.push({ key, topics });
        const prev = rows.get(key.toLowerCase());
        const row: Memory = {
          id: `id-${key}`,
          key: key.toLowerCase(),
          content,
          tags,
          type: type ?? prev?.type ?? null,
          created_at: prev?.created_at ?? "2026-12-08T00:00:00.000Z",
          updated_at: "2026-12-08T01:00:00.000Z",
          content_hash: null,
          applies_to: appliesTo ?? prev?.applies_to ?? null,
          topics: topics ?? prev?.topics ?? null,
        };
        rows.set(row.key, row);
        return row;
      },
      async getMemoryByKey(key: string) {
        return rows.get(key.toLowerCase()) ?? null;
      },
      async getAllMemories() {
        return [...rows.values()];
      },
    } as MemoryService;
    return { service, upserts, rows };
  }

  async function connectClient(service: MemoryService, withMirror = true) {
    const server = createServer({
      memoryService: service,
      source: "source:test",
      mirror: withMirror
        ? { write: writeContextMirror, delete: async () => ({ ok: true }) }
        : undefined,
      loadClosedTopics: () => loadVaultTopicList(vaultDir),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);
    return client;
  }

  beforeEach(async () => {
    prevVault = process.env.CAIRN_VAULT_PATH;
    vaultDir = await mkdtemp(path.join(tmpdir(), "mcp-closed-topics-vault-"));
    remoteDir = await mkdtemp(path.join(tmpdir(), "mcp-closed-topics-remote-"));
    process.env.CAIRN_VAULT_PATH = vaultDir;

    await git(remoteDir, ["init", "--bare", "-q"]);
    await git(vaultDir, ["init", "-q", "-b", "main"]);
    await git(vaultDir, ["config", "user.email", "test@example.com"]);
    await git(vaultDir, ["config", "user.name", "Test"]);
    await git(vaultDir, ["remote", "add", "origin", remoteDir]);

    await mkdir(path.join(vaultDir, "docs"), { recursive: true });
    await mkdir(path.join(vaultDir, "TOPICS"), { recursive: true });
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await mkdir(path.join(vaultDir, "scripts"), { recursive: true });
    await writeFile(path.join(vaultDir, CAIRN_TOPIC_LIST_FILE), SAMPLE_TOPIC_LIST_MD);
    await writeFile(path.join(vaultDir, "scripts", "generate_topic_hubs.py"), FAKE_GENERATOR);
    await writeFile(path.join(vaultDir, "MEMORY.md"), "# Memory Index\n");
    await writeFile(
      path.join(vaultDir, "MEMORY", "fact_legacy_note.md"),
      "---\nname: fact_legacy_note\ndescription: Old note\ntype: fact\ntopics:\n  - old-legacy-topic\n---\n\nOld body.\n"
    );

    await git(vaultDir, ["add", "-A"]);
    await git(vaultDir, ["commit", "-q", "-m", "seed"]);
    await git(vaultDir, ["push", "-q", "origin", "main"]);
  });

  afterEach(async () => {
    if (prevVault === undefined) delete process.env.CAIRN_VAULT_PATH;
    else process.env.CAIRN_VAULT_PATH = prevVault;
    await rm(vaultDir, { recursive: true, force: true });
    await rm(remoteDir, { recursive: true, force: true });
  });

  it("refuses an unknown topic with closest valid ones, writes nothing, and creates no stub hub", async () => {
    const { service, upserts } = fakeService();
    const client = await connectClient(service);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/unknown-topic-test",
        content: "Invented body.",
        tags: ["test"],
        type: "fact",
        topic: "homelab",
      },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain("homelab");
    expect(text).toContain("homelab-services");
    expect(text).toContain("Nothing was written");
    expect(upserts).toEqual([]);
    expect(await readdir(path.join(vaultDir, "TOPICS"))).toEqual([]);
    expect(await readdir(path.join(vaultDir, "MEMORY"))).toEqual(["fact_legacy_note.md"]);
  });

  it("accepts a topic on the closed list and writes both store and mirror", async () => {
    const { service, upserts } = fakeService();
    const client = await connectClient(service);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/valid-topic-test",
        content: "Invented valid body.",
        tags: ["test"],
        type: "fact",
        topic: "homelab-services",
      },
    });

    expect(result.isError).toBeFalsy();
    expect(upserts).toEqual([{ key: "fact/valid-topic-test", topics: ["homelab-services"] }]);
    const page = await readFile(path.join(vaultDir, "MEMORY", "fact_valid_topic_test.md"), "utf8");
    expect(page).toContain("  - homelab-services");
  });

  it("keeps working when updating an existing memory with an old topic and omitting topic", async () => {
    const existing: Memory = {
      id: "id-legacy",
      key: "fact_legacy_note",
      content: "Old body.",
      tags: ["test"],
      type: "fact",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
      content_hash: null,
      applies_to: null,
      topics: ["old-legacy-topic"],
    };
    const { service } = fakeService([existing]);
    const client = await connectClient(service);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact_legacy_note",
        content: "Updated body.",
        tags: ["test"],
        type: "fact",
        reason: "clarify invented note",
      },
    });

    expect(result.isError).toBeFalsy();
    const page = await readFile(path.join(vaultDir, "MEMORY", "fact_legacy_note.md"), "utf8");
    expect(page).toContain("  - old-legacy-topic");
    expect(page).toContain("Updated body.");
  });

  it("keeps writeContextMirror working for reconciler writes of memories with old topics", async () => {
    const res = await writeContextMirror({
      type: "fact",
      key: "fact_legacy_note",
      content: "Reconciled body.",
      topics: ["old-legacy-topic"],
    });
    expect(res.ok).toBe(true);
    const page = await readFile(path.join(vaultDir, "MEMORY", "fact_legacy_note.md"), "utf8");
    expect(page).toContain("  - old-legacy-topic");
    expect(page).toContain("Reconciled body.");
  });

  it("fails closed when docs/memory-topic-list.md is missing from the vault", async () => {
    await rm(path.join(vaultDir, CAIRN_TOPIC_LIST_FILE));
    const { service, upserts } = fakeService();
    const client = await connectClient(service, false);

    const result = await client.callTool({
      name: "memory_remember",
      arguments: {
        key: "fact/missing-list",
        content: "Invented body.",
        tags: ["test"],
        type: "fact",
        topic: "homelab-services",
      },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain(CAIRN_TOPIC_LIST_FILE);
    expect(text).toContain("Nothing was written");
    expect(upserts).toEqual([]);
  });
});
