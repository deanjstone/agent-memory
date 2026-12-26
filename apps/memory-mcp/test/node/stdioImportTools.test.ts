// argus#494. memory_index_sessions and memory_import_context imported
// upsertMemory from the Supabase module directly, so once #367 points stdio at
// the Worker they would have kept writing to Supabase while every other tool
// wrote to D1. Both must write through the MemoryService the entrypoint chose.
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

vi.mock("../../src/services/supabase.js", () => ({
  upsertMemory: vi.fn(async () => {
    throw new Error("wrote to Supabase directly instead of the selected backend");
  }),
}));

vi.mock("../../src/services/sessionIndex.js", () => ({
  collectSessionsToIndex: vi.fn(async () => ({
    filesScanned: 1,
    filesChanged: 1,
    sessionsIndexed: 1,
    sessions: [{ key: "session_abc", content: "summary" }],
  })),
}));

vi.mock("../../src/services/contextImport.js", () => ({
  collectContextFilesToImport: vi.fn(async () => ({
    filesScanned: 1,
    filesChanged: 1,
    memoriesImported: 1,
    records: [{ key: "fact_x", content: "body", tags: ["t"], type: "fact" }],
    skipped: [],
  })),
}));

const { registerSessionIndexTools } = await import("../../src/tools/sessionIndex.js");
const { registerContextImportTools } = await import("../../src/tools/contextImport.js");

interface Write {
  key: string;
  tags: string[];
  type?: MemoryType;
}

function recordingService(writes: Write[]): MemoryService {
  return {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType) {
      writes.push({ key, tags, type });
      return { id: `id-${key}`, key, content, tags, type: type ?? null } as Memory;
    },
  } as MemoryService;
}

async function connect(register: (server: McpServer, service: MemoryService) => void, service: MemoryService) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  register(server, service);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

describe("stdio-only import tools write through the selected backend", () => {
  it("memory_index_sessions", async () => {
    const writes: Write[] = [];
    const client = await connect(registerSessionIndexTools, recordingService(writes));

    const result = await client.callTool({ name: "memory_index_sessions", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(writes).toEqual([{ key: "session_abc", tags: ["session"], type: undefined }]);
  });

  it("memory_import_context", async () => {
    const writes: Write[] = [];
    const client = await connect(registerContextImportTools, recordingService(writes));

    const result = await client.callTool({ name: "memory_import_context", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(writes).toEqual([{ key: "fact_x", tags: ["t"], type: "fact" }]);
  });
});
