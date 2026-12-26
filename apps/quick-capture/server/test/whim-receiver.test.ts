import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { createWhimRouter } from "../src/whim/receiver.js";
import { createWhimStore, type WhimStore } from "../src/whim/store.js";

const BEARER = "bearer-test-token";
const SECRET = "hmac-test-secret";
const NOW_SECONDS = 1_800_000_000;

type Overrides = {
  noteId?: string;
  attemptId?: string;
  timestamp?: number;
  metadataSha?: string;
  audioSha?: string;
  bearer?: string | null;
  signature?: string | null;
  metadata?: Record<string, unknown>;
  audio?: Buffer;
};

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function signatureFor(input: {
  timestamp: number;
  noteId: string;
  attemptId: string;
  metadataSha: string;
  audioSha: string;
}): string {
  const text = [
    "v1",
    String(input.timestamp),
    input.noteId,
    input.attemptId,
    input.metadataSha,
    input.audioSha,
  ].join("\n");
  return `v1=${createHmac("sha256", SECRET).update(text, "utf8").digest("hex")}`;
}

async function buildMultipart(metadata: Buffer, audio: Buffer): Promise<{ body: Buffer; contentType: string }> {
  const form = new FormData();
  form.append("metadata", new Blob([metadata], { type: "application/json" }), "metadata.json");
  form.append("audio", new Blob([audio], { type: "audio/mp4" }), "audio.m4a");
  const response = new Response(form);
  return {
    body: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get("content-type") ?? "",
  };
}

async function sendNote(app: express.Express, overrides: Overrides = {}) {
  const noteId = overrides.noteId ?? randomUUID();
  const attemptId = overrides.attemptId ?? randomUUID();
  const timestamp = overrides.timestamp ?? NOW_SECONDS;
  const audio = overrides.audio ?? Buffer.from("fake-aac-audio-bytes");
  const metadataObject = {
    schema_version: 1,
    event: "note.created",
    note_id: noteId,
    attempt_id: attemptId,
    created_at: "2027-01-01T00:00:00Z",
    duration_ms: 42000,
    source: "iphone",
    title: "Idea for the onboarding flow",
    title_source: "transcription",
    capture_outcome: "completed",
    workflow_id: "default",
    audio: { sha256: sha256Hex(audio), size_bytes: audio.length },
    app: { version: "1.0.0", build: "1" },
    ...overrides.metadata,
  };
  const metadata = Buffer.from(JSON.stringify(metadataObject), "utf8");
  const metadataSha = overrides.metadataSha ?? sha256Hex(metadata);
  const audioSha = overrides.audioSha ?? sha256Hex(audio);
  const signature =
    overrides.signature === undefined
      ? signatureFor({ timestamp, noteId, attemptId, metadataSha, audioSha })
      : overrides.signature;
  const bearer = overrides.bearer === undefined ? BEARER : overrides.bearer;

  const multipart = await buildMultipart(metadata, audio);
  const req = request(app)
    .post("/api/whim")
    .set("Content-Type", multipart.contentType)
    .set("X-Whim-Note-ID", noteId)
    .set("X-Whim-Attempt-ID", attemptId)
    .set("X-Whim-Timestamp", String(timestamp))
    .set("X-Whim-Metadata-SHA256", metadataSha)
    .set("X-Whim-Audio-SHA256", audioSha);
  if (bearer !== null) req.set("Authorization", `Bearer ${bearer}`);
  if (signature !== null) req.set("X-Whim-Signature", signature);
  return { noteId, response: await req.send(multipart.body) };
}

describe("POST /receive (Whim webhook receiver)", () => {
  let storeDirectory: string;
  let store: WhimStore;
  let app: express.Express;

  beforeEach(() => {
    storeDirectory = mkdtempSync(join(tmpdir(), "whim-receiver-"));
    store = createWhimStore(storeDirectory);
    app = express();
    app.use(
      "/api/whim",
      createWhimRouter({
        store,
        bearerToken: BEARER,
        hmacSecret: SECRET,
        now: () => NOW_SECONDS,
      }),
    );
  });

  afterEach(() => {
    rmSync(storeDirectory, { recursive: true, force: true });
  });

  it("accepts a signed note, stores it durably and echoes the note ID", async () => {
    const { noteId, response } = await sendNote(app);

    expect(response.status).toBe(200);
    expect(response.headers["x-whim-note-id"]).toBe(noteId);
    expect(response.body).toEqual({ note_id: noteId, duplicate: false });
    expect(store.listPending().map((note) => note.noteId)).toEqual([noteId]);
  });

  it("refuses a wrong bearer token and stores nothing", async () => {
    const { response } = await sendNote(app, { bearer: "not-the-token" });

    expect(response.status).toBe(401);
    expect(store.listPending()).toEqual([]);
  });

  it("refuses a missing bearer token", async () => {
    const { response } = await sendNote(app, { bearer: null });

    expect(response.status).toBe(401);
    expect(store.listPending()).toEqual([]);
  });

  it("refuses a bad signature and stores nothing", async () => {
    const { response } = await sendNote(app, { signature: "v1=" + "0".repeat(64) });

    expect(response.status).toBe(401);
    expect(store.listPending()).toEqual([]);
  });

  it("refuses a request with no signature", async () => {
    const { response } = await sendNote(app, { signature: null });

    expect(response.status).toBe(401);
    expect(store.listPending()).toEqual([]);
  });

  it("refuses a signed request more than five minutes off the clock", async () => {
    const { response } = await sendNote(app, { timestamp: NOW_SECONDS - 301 });

    expect(response.status).toBe(401);
    expect(store.listPending()).toEqual([]);
  });

  it("accepts a signed request within five minutes of the clock", async () => {
    const { response } = await sendNote(app, { timestamp: NOW_SECONDS - 299 });

    expect(response.status).toBe(200);
  });

  it("refuses a metadata hash that does not match the metadata bytes", async () => {
    const { response } = await sendNote(app, { metadataSha: "a".repeat(64) });

    expect(response.status).toBe(400);
    expect(store.listPending()).toEqual([]);
  });

  it("refuses an audio hash that does not match the audio bytes", async () => {
    const { response } = await sendNote(app, { audioSha: "b".repeat(64) });

    expect(response.status).toBe(400);
    expect(store.listPending()).toEqual([]);
  });

  it("refuses a note ID that is not a UUID, so it cannot escape the store directory", async () => {
    const { response } = await sendNote(app, { noteId: "../../escape" });

    expect(response.status).toBe(400);
    expect(store.listPending()).toEqual([]);
  });

  it("makes one note when the same note ID arrives twice and keeps the first payload", async () => {
    const { noteId } = await sendNote(app, { metadata: { title: "first title" } });
    const second = await sendNote(app, { noteId, metadata: { title: "second title" } });

    expect(second.response.status).toBe(200);
    expect(second.response.body).toEqual({ note_id: noteId, duplicate: true });
    expect(store.listPending()).toHaveLength(1);
    expect(store.listPending()[0].metadata.title).toBe("first title");
  });

  it("acknowledges configuration.test and saves nothing", async () => {
    const { response } = await sendNote(app, { metadata: { event: "configuration.test" } });

    expect(response.status).toBe(200);
    expect(response.body.duplicate).toBe(false);
    expect(store.listPending()).toEqual([]);
  });

  it("keeps an accepted note pending after the store is reopened, as after a restart", async () => {
    const { noteId } = await sendNote(app);
    const reopened = createWhimStore(storeDirectory);

    expect(reopened.listPending().map((note) => note.noteId)).toEqual([noteId]);
    expect(reopened.listPending()[0].audio.equals(Buffer.from("fake-aac-audio-bytes"))).toBe(true);
  });

  it("answers 503 when the store cannot write, so Whim retries", async () => {
    const failingStore: WhimStore = {
      save: async () => {
        throw new Error("disk full");
      },
      listPending: () => [],
    };
    const failingApp = express();
    failingApp.use(
      "/api/whim",
      createWhimRouter({ store: failingStore, bearerToken: BEARER, hmacSecret: SECRET, now: () => NOW_SECONDS }),
    );

    const { response } = await sendNote(failingApp);

    expect(response.status).toBe(503);
  });
});
