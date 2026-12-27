// sync-files-to-supabase, the SessionStart files→store sync, run in the
// deployed flat layout against a stand-in Worker (argus#720).
//
// It reads only the flat MEMORY/ directory, so a memory filed outside
// it, or a page whose frontmatter `name` is not its row's key, looks
// absent to it. It used to soft-delete every such row. On 2026-10-15 that
// tombstoned seven memories, and the store→files reconciler then deleted their
// files once the filing agent had moved them into MEMORY. Absence-deletion
// belongs to the reindex alone, behind the reconciler's marker (ADR-006).
//
// It also upserted every page under its frontmatter `name` with no `type`, so a
// page whose `name` is not its row's key became an untyped duplicate row, and a
// forgotten key came back the next session (argus#747). One round-trip per
// page made a pass take ~160 s (argus#749).
//
// Each case points the script at its own URL path prefix and records only
// requests under it: on the shared homelab CI runner, unrelated connections
// reach the stand-in's port too (two stray `GET /` requests failed main, run
// 39042886560; the same thing hit envPrecedence.test.ts in run 37845197027).
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFlatRuntime, type FlatRuntime } from "./flatRuntime.js";

describe("sync-files-to-supabase", () => {
  let server: Server;
  let baseUrl: string;
  let runtime: FlatRuntime;
  let vaultDir: string;
  const ops: Array<{ op: string; body: { key?: string; type?: string } }> = [];
  let prefix = "";
  let caseNumber = 0;

  const storedRows: Array<{ key: string; content: string; tags: string[]; type: string; updated_at?: string }> = [
    { key: "pattern_on_disk", content: "Old body.", tags: ["pattern"], type: "pattern", updated_at: "" },
    { key: "preference_moved", content: "Moved body.", tags: ["preference"], type: "preference", updated_at: "" },
    { key: "example-theme-six/renamed-page", content: "Body.", tags: ["fact"], type: "fact", updated_at: "" },
    { key: "preferences/example-tables", content: "Same.", tags: ["preference"], type: "preference", updated_at: "" },
  ];
  const tombstones = [{ key: "decisions/forgotten", type: "decision", deleted_at: "2026-10-17T00:00:00Z" }];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const url = req.url ?? "";
        if (!url.startsWith(`${prefix}/api/`)) {
          res.writeHead(404);
          return res.end();
        }
        const op = url.slice(`${prefix}/api/`.length);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { key?: string; type?: string };
        ops.push({ op, body });
        res.writeHead(200, { "content-type": "application/json" });
        if (op === "getAllMemories") return res.end(JSON.stringify(storedRows));
        if (op === "getTombstonedMemories") return res.end(JSON.stringify(tombstones));
        if (op === "deleteMemory") return res.end(JSON.stringify({ key: body.key, type: null }));
        res.end(JSON.stringify({ ...body, id: "x", created_at: "", updated_at: "" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
    runtime = await createFlatRuntime();

    vaultDir = await mkdtemp(path.join(tmpdir(), "sync-files-vault-"));
    await mkdir(path.join(vaultDir, "MEMORY"), { recursive: true });
    await mkdir(path.join(vaultDir, "06.REFERENCE"), { recursive: true });
    await writeFile(
      path.join(vaultDir, "MEMORY", "pattern_on_disk.md"),
      "---\nname: pattern_on_disk\ntype: pattern\n---\n\nNew body.\n"
    );
    await writeFile(
      path.join(vaultDir, "MEMORY", "fact_renamed_page.md"),
      "---\nname: fact_renamed_page\ntype: fact\n---\n\nBody.\n"
    );
    await writeFile(
      path.join(vaultDir, "06.REFERENCE", "preference_moved.md"),
      "---\nname: preference_moved\ntype: preference\n---\n\nMoved body.\n"
    );
    await writeFile(
      path.join(vaultDir, "MEMORY", "preference_example_tables.md"),
      "---\nname: preference_example_tables\ntype: preference\n---\n\nSame.\n"
    );
    await writeFile(
      path.join(vaultDir, "MEMORY", "decision_forgotten.md"),
      "---\nname: decision_forgotten\ntype: decision\n---\n\nForgotten, page not yet reconciled away.\n"
    );
  });

  beforeEach(() => {
    ops.length = 0;
    prefix = `/case-${++caseNumber}`;
  });

  function run(extraEnv: Record<string, string> = {}) {
    return runtime.run("sync-files-to-supabase.ts", {
      MEMORY_WORKER_URL: `${baseUrl}${prefix}`,
      MEMORY_WORKER_TOKEN: "test-token",
      CAIRN_VAULT_PATH: vaultDir,
      ...extraEnv,
    });
  }

  const upsertedKeys = () => ops.filter((o) => o.op === "upsertMemory").map((o) => o.body.key);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.remove();
    await rm(vaultDir, { recursive: true, force: true });
  });

  it("upserts what is on disk and soft-deletes nothing it cannot see", async () => {
    await runtime.writeEnvFile("");
    await run();

    expect(upsertedKeys()).toContain("pattern_on_disk");
    expect(ops.filter((o) => o.op === "deleteMemory").map((o) => o.body.key)).toEqual([]);
  });

  it("creates no untyped row for a page whose name is not its typed row's key", async () => {
    await run();

    expect(upsertedKeys()).not.toContain("fact_renamed_page");
    expect(upsertedKeys()).not.toContain("preference_example_tables");
    for (const op of ops.filter((o) => o.op === "upsertMemory")) expect(op.body.type).toBeTruthy();
  });

  it("does not revive a forgotten key whose page is still on disk", async () => {
    await run();

    expect(upsertedKeys()).not.toContain("decision_forgotten");
    expect(upsertedKeys()).not.toContain("decisions/forgotten");
  });

  it("writes only the pages that changed, after one listing of each kind", async () => {
    // A stray client on the runner, which must not count as the script's.
    await Promise.all([fetch(`${baseUrl}/`), fetch(`${baseUrl}/api/getAllMemories`)]);
    const { stdout } = await run();

    expect(ops.map((o) => o.op).sort()).toEqual(["getAllMemories", "getTombstonedMemories", "upsertMemory"]);
    expect(upsertedKeys()).toEqual(["pattern_on_disk"]);
    expect(stdout).toMatch(/memory-sync \(worker\): 1 upserted, 0 errors/);
  });

  it("leaves a row updated after its page was last written alone", async () => {
    // The page on disk is older than the row: the store update has not been
    // mirrored yet, so overwriting the row with the page would undo it.
    const row = storedRows[0];
    const original = row.updated_at;
    row.updated_at = "2099-01-01T00:00:00Z";
    try {
      await run();
    } finally {
      row.updated_at = original;
    }

    expect(upsertedKeys()).not.toContain("pattern_on_disk");
  });

  it("reads but never writes under MEMORY_SYNC_DRY_RUN", async () => {
    const { stdout } = await run({ MEMORY_SYNC_DRY_RUN: "1" });

    expect(ops.filter((o) => o.op === "upsertMemory")).toEqual([]);
    expect(stdout).toMatch(/dry run/);
  });
});
