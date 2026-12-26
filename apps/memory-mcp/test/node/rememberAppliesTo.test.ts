// argus#571: what an agent calling memory_remember sees for `applies_to` — the
// accepted value as stored, every rejection's text, and the JSON schema the
// tool advertises. Pinned through the MCP client rather than against the zod
// schema, so moving where the rules live cannot change any of it unnoticed.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { APPLIES_TO_BROAD_DOMAINS, MAX_APPLIES_TO_SCOPES } from "../../src/constants.js";
import type { Memory, MemoryService, MemoryType } from "../../src/types.js";

const unused = async () => {
  throw new Error("not used");
};

function fakeService() {
  const stored: Array<string[] | undefined> = [];
  const service = {
    async upsertMemory(key: string, content: string, tags: string[], type?: MemoryType, appliesTo?: string[]) {
      stored.push(appliesTo);
      const memory: Memory = {
        id: `id-${key}`,
        key,
        content,
        tags,
        type: type ?? null,
        created_at: "2026-10-09T00:00:00.000Z",
        updated_at: "2026-10-09T00:00:00.000Z",
        content_hash: null,
        applies_to: appliesTo ?? null,
      };
      return memory;
    },
    async stampSourceIfUnchanged() { return null; },
    async repointMemoryContentIfUnchanged() { return null; },
    async getMemoryByKey() {
      return null;
    },
    searchMemories: unused,
    listMemories: unused,
    deleteMemory: unused,
    getAllMemories: unused,
    getTombstonedMemories: unused,
    logRecallEvents: unused,
    queryRecallEvents: unused,
  } as MemoryService;
  return { service, stored };
}

async function connect(service: MemoryService) {
  const server = createServer({ memoryService: service, source: "source:test" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

async function remember(appliesTo: unknown) {
  const { service, stored } = fakeService();
  const client = await connect(service);
  const result = await client.callTool({
    name: "memory_remember",
    arguments: { key: "fact_scoped", content: "body", applies_to: appliesTo },
  });
  return { result, stored };
}

// The text an agent reads back: the SDK's prefix, then one `<message> at <path>` line per zod issue.
async function rejection(appliesTo: unknown): Promise<{ text: string; lines: string[] }> {
  const { result, stored } = await remember(appliesTo);
  expect(result.isError).toBe(true);
  expect(stored).toEqual([]);
  const text = (result.content as Array<{ type: string; text: string }>)[0].text;
  const prefix = "MCP error -32602: Input validation error: Invalid arguments for tool memory_remember: ";
  expect(text.startsWith(prefix)).toBe(true);
  return { text, lines: text.slice(prefix.length).split("\n") };
}

const scopeMessage = (scope: string) =>
  `"${scope}" is not a valid applies_to scope — use a broad domain ` +
  `(${APPLIES_TO_BROAD_DOMAINS.join(", ")}) or a repo name ` +
  `(lowercase alphanumeric with . _ -, starting and ending alphanumeric, max 64 chars)`;

describe("memory_remember applies_to (argus#571)", () => {
  it("stores the list deduplicated, order preserved", async () => {
    const { result, stored } = await remember(["wsl2", "argus", "wsl2"]);
    expect(result.isError).toBeFalsy();
    expect(stored).toEqual([["wsl2", "argus"]]);
  });

  it("passes no scopes through when the field is omitted", async () => {
    const { result, stored } = await remember(undefined);
    expect(result.isError).toBeFalsy();
    expect(stored).toEqual([undefined]);
  });

  it("accepts exactly the cap", async () => {
    const atCap = Array.from({ length: MAX_APPLIES_TO_SCOPES }, (_, i) => `repo-${i}`);
    const { result, stored } = await remember(atCap);
    expect(result.isError).toBeFalsy();
    expect(stored).toEqual([atCap]);
  });

  it("rejects an empty list", async () => {
    expect((await rejection([])).lines).toEqual([
      "applies_to must name at least one scope — omit it entirely to leave it unset at applies_to",
    ]);
  });

  it("rejects an invalid scope, naming it and its position", async () => {
    expect((await rejection(["argus", "all repos", "wsl2"])).lines).toEqual([
      `${scopeMessage("all repos")} at applies_to[1]`,
    ]);
  });

  it("reports every invalid scope, not only the first", async () => {
    expect((await rejection(["all repos", "Argus"])).lines).toEqual([
      `${scopeMessage("all repos")} at applies_to[0]`,
      `${scopeMessage("Argus")} at applies_to[1]`,
    ]);
  });

  it("rejects a list over the cap", async () => {
    const tooMany = Array.from({ length: MAX_APPLIES_TO_SCOPES + 1 }, (_, i) => `repo-${i}`);
    expect((await rejection(tooMany)).lines).toEqual([
      `Too big: expected array to have <=${MAX_APPLIES_TO_SCOPES} items at applies_to`,
    ]);
  });

  it("reports an invalid scope and the cap together", async () => {
    const tooMany = [...Array.from({ length: MAX_APPLIES_TO_SCOPES + 1 }, (_, i) => `repo-${i}`), "Bad"];
    expect((await rejection(tooMany)).lines).toEqual([
      `${scopeMessage("Bad")} at applies_to[${MAX_APPLIES_TO_SCOPES + 1}]`,
      `Too big: expected array to have <=${MAX_APPLIES_TO_SCOPES} items at applies_to`,
    ]);
  });

  it("rejects an over-long scope", async () => {
    const long = "a".repeat(65);
    expect((await rejection([long])).lines).toEqual([
      "Too big: expected string to have <=64 characters at applies_to[0]",
      `${scopeMessage(long)} at applies_to[0]`,
    ]);
  });

  it("rejects a non-string scope and a non-list value", async () => {
    expect((await rejection([1])).lines).toEqual([
      "Invalid input: expected string, received number at applies_to[0]",
    ]);
    expect((await rejection("argus")).lines).toEqual([
      "Invalid input: expected array, received string at applies_to",
    ]);
  });

  it("advertises the list bounds in the tool's input schema", async () => {
    const client = await connect(fakeService().service);
    const { tools } = await client.listTools();
    const remember = tools.find((tool) => tool.name === "memory_remember");
    expect(remember?.inputSchema.properties?.applies_to).toEqual({
      description: `Scopes this memory applies to: broad domains (${APPLIES_TO_BROAD_DOMAINS.join(", ")}) and/or repo names. Omit to leave unset.`,
      minItems: 1,
      maxItems: MAX_APPLIES_TO_SCOPES,
      type: "array",
      items: { type: "string", maxLength: 64 },
    });
  });
});
