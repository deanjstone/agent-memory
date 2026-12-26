import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createCaptureRouter } from "../src/routes/capture.js";
import { MemoryWriteError, type MemoryWrite, type MemoryWriter } from "../src/memory-mcp.js";

function fakeSupabase(events: unknown[] = []): SupabaseClient {
  let seq = 0;

  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- partial Supabase client stub; only rpc/from are exercised
  return {
    rpc: vi.fn(async () => {
      seq += 1;
      return { data: seq, error: null };
    }),
    from: vi.fn(() => ({
      insert: vi.fn(async (event: unknown) => {
        events.push(event);
        return { error: null };
      }),
    })),
  } as unknown as SupabaseClient;
}

describe("POST /api/capture", () => {
  let inboxDir: string;
  let writes: MemoryWrite[];
  let events: unknown[];
  let app: express.Express;

  function appWith(writeMemory: MemoryWriter | undefined, supabase?: SupabaseClient): express.Express {
    const instance = express();
    instance.use(express.json());
    instance.use("/api", createCaptureRouter({ cortexInboxDir: inboxDir, writeMemory }, supabase ?? fakeSupabase(events)));
    return instance;
  }

  beforeEach(() => {
    inboxDir = mkdtempSync(join(tmpdir(), "quick-capture-test-"));
    writes = [];
    events = [];
    app = appWith(async (write) => {
      writes.push(write);
    });
  });

  afterEach(() => {
    rmSync(inboxDir, { recursive: true, force: true });
  });

  it("writes the capture file to the inbox dir and responds 201 with the filename", async () => {
    const res = await request(app)
      .post("/api/capture")
      .send({ title: "Ship the widget", body: "Needs a blue button.", capture_type: "idea" });

    expect(res.status).toBe(201);
    expect(res.body.filename).toMatch(/^\d{4}-\d{2}-\d{2}_capture-001_idea_general_ship-the-widget\.md$/);

    const written = readdirSync(inboxDir);
    expect(written).toEqual([res.body.filename]);

    const content = readFileSync(join(inboxDir, res.body.filename), "utf8");
    expect(content).toContain("Needs a blue button.");
  });

  it("increments the daily sequence number across successive captures", async () => {
    const first = await request(app)
      .post("/api/capture")
      .send({ title: "First", body: "one", capture_type: "idea" });
    const second = await request(app)
      .post("/api/capture")
      .send({ title: "Second", body: "two", capture_type: "task" });

    expect(first.body.filename).toMatch(/^\d{4}-\d{2}-\d{2}_capture-001_idea_general_first\.md$/);
    expect(second.body.filename).toMatch(/^\d{4}-\d{2}-\d{2}_capture-002_task_general_second\.md$/);
  });

  it.each([
    ["title", { body: "b", capture_type: "idea" }],
    ["body", { title: "t", capture_type: "idea" }],
    ["capture_type", { title: "t", body: "b" }],
  ])("responds 400 when %s is missing, and writes no file", async (_field, payload) => {
    const res = await request(app).post("/api/capture").send(payload);

    expect(res.status).toBe(400);
    expect(readdirSync(inboxDir)).toEqual([]);
  });

  it("responds 502 and writes no file when the sequence RPC fails", async () => {
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- partial Supabase client stub; only rpc/from are exercised
    const failingSupabase = {
      rpc: vi.fn(async () => ({ data: null, error: { message: "boom" } })),
      from: vi.fn(),
    } as unknown as SupabaseClient;

    const failingApp = appWith(undefined, failingSupabase);

    const res = await request(failingApp)
      .post("/api/capture")
      .send({ title: "Doomed", body: "b", capture_type: "idea" });

    expect(res.status).toBe(502);
    expect(readdirSync(inboxDir)).toEqual([]);
  });

  it("defaults to the cortex inbox dir when vault is omitted, and writes no memory", async () => {
    const res = await request(app)
      .post("/api/capture")
      .send({ title: "Default vault", body: "b", capture_type: "idea" });

    expect(res.status).toBe(201);
    expect(readdirSync(inboxDir)).toEqual([res.body.filename]);
    expect(writes).toEqual([]);

    const content = readFileSync(join(inboxDir, res.body.filename), "utf8");
    expect(content).toContain("vault: cortex");
  });

  it("writes a vault: context capture through memory_remember and no file", async () => {
    const res = await request(app)
      .post("/api/capture")
      .send({ title: "Save this", body: "b", capture_type: "idea", vault: "context" });

    expect(res.status).toBe(201);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ type: "question", description: "Save this" });
    expect(res.body).toEqual({ key: writes[0]?.key });
    expect(readdirSync(inboxDir)).toEqual([]);
  });

  it("records telemetry for a context capture, with the memory key where the filename went", async () => {
    await request(app).post("/api/capture").send({ title: "Save this", body: "b", capture_type: "idea", vault: "context" });

    expect(events).toEqual([
      { capture_type: "idea", vault: "context", repo: null, filename: writes[0]?.key, sequence: 1 },
    ]);
  });

  it("responds 502 and records nothing when memory-mcp refuses the write", async () => {
    const failing = appWith(async () => {
      throw new MemoryWriteError("memory-mcp returned HTTP 401");
    });

    const res = await request(failing)
      .post("/api/capture")
      .send({ title: "Save this", body: "b", capture_type: "idea", vault: "context" });

    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/HTTP 401/);
    expect(events).toEqual([]);
    expect(readdirSync(inboxDir)).toEqual([]);
  });

  it("responds 503 for a context capture when no memory-mcp token is configured, but still writes cortex", async () => {
    const unconfigured = appWith(undefined);

    const context = await request(unconfigured)
      .post("/api/capture")
      .send({ title: "Save this", body: "b", capture_type: "idea", vault: "context" });
    const cortex = await request(unconfigured)
      .post("/api/capture")
      .send({ title: "Keep this", body: "b", capture_type: "idea", vault: "cortex" });

    expect(context.status).toBe(503);
    expect(context.body.error).toMatch(/MEMORY_MCP_TOKEN/);
    expect(cortex.status).toBe(201);
    expect(readdirSync(inboxDir)).toEqual([cortex.body.filename]);
  });

  it.each([
    ["an unknown capture_type", { title: "t", body: "b", capture_type: "note" }],
    ["an unknown vault", { title: "t", body: "b", capture_type: "idea", vault: "notes" }],
    ["a malformed repo", { title: "t", body: "b", capture_type: "idea", repo: "x\nstatus: done" }],
    ["a memory capture without candidate_type", { title: "t", body: "b", capture_type: "memory", vault: "context" }],
  ])("responds 400 with an error message for %s, and writes no file", async (_case, payload) => {
    const res = await request(app).post("/api/capture").send(payload);

    expect(res.status).toBe(400);
    expect(res.body.error).toEqual(expect.any(String));
    expect(readdirSync(inboxDir)).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("writes a memory capture as a memory of its candidate_type", async () => {
    const res = await request(app).post("/api/capture").send({
      title: "Prefer pnpm",
      body: "Use pnpm for personal projects.",
      capture_type: "memory",
      candidate_type: "preference",
      vault: "context",
    });

    expect(res.status).toBe(201);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: "preference",
      description: "Prefer pnpm",
      tags: ["quick-capture", "capture-memory"],
    });
    expect(writes[0]?.content).toContain("Use pnpm for personal projects.");
    expect(res.body).toEqual({ key: writes[0]?.key });
  });
});
