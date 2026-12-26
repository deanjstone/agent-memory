// memory_snapshot (stdio/Worker tool) and scripts/sync-snapshot.ts render the
// same rows through one function (argus#570). These are golden tests: the
// expected markdown was captured from the two renderers as they were before
// that merge, so any drift in either path fails here.
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerMemoryTools } from "../../src/tools/memory.js";
import type { Memory, MemoryService } from "../../src/types.js";
import {
  SCRIPT_SNAPSHOT_EMPTY_GOLDEN,
  SCRIPT_SNAPSHOT_GOLDEN,
  SCRIPT_TIMESTAMP,
  SNAPSHOT_ROWS,
  TOOL_SNAPSHOT_EMPTY_GOLDEN,
  TOOL_SNAPSHOT_GOLDEN,
} from "./fixtures/snapshotGolden.js";
import { createFlatRuntime, type FlatRuntime } from "./flatRuntime.js";

function serviceReturning(rows: Memory[]): MemoryService {
  const unused = async () => {
    throw new Error("not used by memory_snapshot");
  };
  return {
    upsertMemory: unused,
    stampSourceIfUnchanged: unused,
    repointMemoryContentIfUnchanged: unused,
    getMemoryByKey: unused,
    searchMemories: unused,
    listMemories: unused,
    deleteMemory: unused,
    getAllMemories: async () => rows,
    getTombstonedMemories: unused,
    logRecallEvents: unused,
    queryRecallEvents: unused,
  } as MemoryService;
}

async function toolSnapshot(rows: Memory[]): Promise<string> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerMemoryTools(server, { service: serviceReturning(rows), source: "source:test" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  const result = await client.callTool({ name: "memory_snapshot", arguments: {} });
  return (result.structuredContent as { markdown: string }).markdown;
}

describe("memory_snapshot output", () => {
  it("is unchanged for the golden rows", async () => {
    expect(await toolSnapshot(SNAPSHOT_ROWS)).toBe(TOOL_SNAPSHOT_GOLDEN);
  });

  it("is unchanged for an empty store", async () => {
    expect(await toolSnapshot([])).toBe(TOOL_SNAPSHOT_EMPTY_GOLDEN);
  });
});

// The script is run for real, as a subprocess in the deployed flat layout,
// against a stand-in Worker: it is a top-level entrypoint, so its output is
// only observable by running it.
describe("sync-snapshot output", () => {
  let rows: Memory[] = [];
  let server: Server;
  let baseUrl: string;
  let runtime: FlatRuntime;

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(req.url === "/api/getAllMemories" ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(rows));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
    runtime = await createFlatRuntime();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.remove();
  });

  async function scriptSnapshot(input: Memory[], name: string): Promise<string> {
    rows = input;
    const dest = path.join(runtime.dir, name);
    await runtime.run("sync-snapshot.ts", {
      MEMORY_WORKER_URL: baseUrl,
      MEMORY_WORKER_TOKEN: "test-token",
      SNAPSHOT_DEST: dest,
    });
    const written = await readFile(dest, "utf8");
    return written.replace(/Auto-generated [^ ]+\. /, `Auto-generated ${SCRIPT_TIMESTAMP}. `);
  }

  it("is unchanged for the golden rows", async () => {
    expect(await scriptSnapshot(SNAPSHOT_ROWS, "rows.md")).toBe(SCRIPT_SNAPSHOT_GOLDEN);
  });

  it("is unchanged for an empty store", async () => {
    expect(await scriptSnapshot([], "empty.md")).toBe(SCRIPT_SNAPSHOT_EMPTY_GOLDEN);
  });
});
