import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWhimStore } from "../src/whim/store.js";
import { createWhimWorker } from "../src/whim/worker.js";
import type { Transcriber } from "../src/whim/transcription.js";

function metadataFor(noteId: string) {
  return {
    schema_version: 1,
    event: "note.created",
    note_id: noteId,
    created_at: "2027-01-01T09:30:00+11:00",
    source: "iphone",
    title: "Voice note",
  };
}

describe("createWhimWorker", () => {
  let root: string;
  let whimDir: string;
  let inboxDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "whim-worker-"));
    whimDir = join(root, "whim");
    inboxDir = join(root, "inbox");
    mkdirSync(inboxDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const worker = (transcriber: Transcriber) =>
    createWhimWorker({
      store: createWhimStore(whimDir),
      whimDir,
      cortexInboxDir: inboxDir,
      transcriber,
      maxAttempts: 3,
      intervalMs: 60_000,
      now: () => Date.parse("2027-01-02T00:00:00Z"),
      onError: () => undefined,
    });

  it("transcribes a note that was pending before the worker started", async () => {
    const noteId = randomUUID();
    const store = createWhimStore(whimDir);
    await store.save({
      noteId,
      metadata: metadataFor(noteId),
      metadataBytes: Buffer.from(JSON.stringify(metadataFor(noteId))),
      audio: Buffer.from("audio"),
    });

    await worker({ transcribe: async () => "Pick up milk." }).tick();

    expect(readFileSync(join(inboxDir, `whim-${noteId}.md`), "utf8")).toContain("Pick up milk.");
  });

  it("does not start a second pass while one is still running", async () => {
    const noteId = randomUUID();
    const store = createWhimStore(whimDir);
    await store.save({
      noteId,
      metadata: metadataFor(noteId),
      metadataBytes: Buffer.from(JSON.stringify(metadataFor(noteId))),
      audio: Buffer.from("audio"),
    });
    let calls = 0;
    const slow: Transcriber = {
      transcribe: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return "text";
      },
    };
    const whimWorker = worker(slow);

    await Promise.all([whimWorker.tick(), whimWorker.tick()]);

    expect(calls).toBe(1);
  });

  it("reports a failed pass to onError without rejecting, so the timer keeps running", async () => {
    const noteId = randomUUID();
    const store = createWhimStore(whimDir);
    await store.save({
      noteId,
      metadata: metadataFor(noteId),
      metadataBytes: Buffer.from(JSON.stringify(metadataFor(noteId))),
      audio: Buffer.from("audio"),
    });
    writeFileSync(join(whimDir, noteId, "metadata.json"), "not json", "utf8");
    const errors: unknown[] = [];
    const whimWorker = createWhimWorker({
      store: createWhimStore(whimDir),
      whimDir,
      cortexInboxDir: inboxDir,
      transcriber: { transcribe: async () => "text" },
      maxAttempts: 3,
      intervalMs: 60_000,
      now: () => 0,
      onError: (error) => errors.push(error),
    });

    await expect(whimWorker.tick()).resolves.toBeUndefined();

    expect(errors).toHaveLength(1);
    expect(existsSync(join(whimDir, noteId, "audio.m4a"))).toBe(true);
  });
});
