import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWhimStore } from "../src/whim/store.js";
import {
  runTranscriptionPass,
  purgeExpiredAudio,
  type Transcriber,
} from "../src/whim/transcription.js";

const NOTE_ID = randomUUID();
const OTHER_NOTE_ID = randomUUID();
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;

function metadataFor(noteId: string) {
  return {
    schema_version: 1,
    event: "note.created",
    note_id: noteId,
    created_at: "2027-01-01T09:30:00+11:00",
    duration_ms: 300000,
    source: "iphone",
    title: "Idea for the onboarding flow",
    title_source: "transcription",
  };
}

async function storeNote(whimDir: string, noteId: string, audio = Buffer.from("fake-audio")) {
  const store = createWhimStore(whimDir);
  const metadataBytes = Buffer.from(JSON.stringify(metadataFor(noteId)), "utf8");
  await store.save({ noteId, metadata: metadataFor(noteId), metadataBytes, audio });
  return store;
}

const succeeding: Transcriber = {
  transcribe: async () => "Remember to book the dentist.",
};

const failing: Transcriber = {
  transcribe: async () => {
    throw new Error("model exited with status 1");
  },
};

describe("runTranscriptionPass", () => {
  let root: string;
  let whimDir: string;
  let inboxDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "whim-transcription-"));
    whimDir = join(root, "whim");
    inboxDir = join(root, "inbox");
    mkdirSync(inboxDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const options = (transcriber: Transcriber, now = () => Date.parse("2027-01-02T00:00:00Z")) => ({
    whimDir,
    cortexInboxDir: inboxDir,
    transcriber,
    maxAttempts: MAX_ATTEMPTS,
    now,
  });

  it("writes one inbox note with title, transcript, recorded time and source, then stops listing the note as pending", async () => {
    const store = await storeNote(whimDir, NOTE_ID);

    const processed = await runTranscriptionPass(store, options(succeeding));

    expect(processed).toBe(1);
    const note = readFileSync(join(inboxDir, `whim-${NOTE_ID}.md`), "utf8");
    expect(note).toContain('title: "Idea for the onboarding flow"');
    expect(note).toContain("recorded_at: \"2027-01-01T09:30:00+11:00\"");
    expect(note).toContain('source: "iphone"');
    expect(note).toContain("Remember to book the dentist.");
    expect(store.listPending()).toEqual([]);
  });

  it("keeps the audio and retries a failed transcription on later passes", async () => {
    const store = await storeNote(whimDir, NOTE_ID);

    await runTranscriptionPass(store, options(failing));

    expect(existsSync(join(whimDir, NOTE_ID, "audio.m4a"))).toBe(true);
    expect(store.listPending().map((note) => note.noteId)).toEqual([NOTE_ID]);
    expect(existsSync(join(inboxDir, `whim-${NOTE_ID}.md`))).toBe(false);
  });

  it("leaves a visible inbox note once attempts run out, and keeps the audio", async () => {
    const store = await storeNote(whimDir, NOTE_ID);

    for (let pass = 0; pass < MAX_ATTEMPTS; pass += 1) {
      await runTranscriptionPass(store, options(failing));
    }

    const note = readFileSync(join(inboxDir, `whim-${NOTE_ID}.md`), "utf8");
    expect(note).toContain("Transcription failed");
    expect(note).toContain(`attempts: ${MAX_ATTEMPTS}`);
    expect(existsSync(join(whimDir, NOTE_ID, "audio.m4a"))).toBe(true);
    expect(store.listPending()).toEqual([]);
  });

  it("does not transcribe a note twice after a restart", async () => {
    const store = await storeNote(whimDir, NOTE_ID);
    await runTranscriptionPass(store, options(succeeding));

    const restartedStore = createWhimStore(whimDir);
    let calls = 0;
    const counting: Transcriber = {
      transcribe: async () => {
        calls += 1;
        return "again";
      },
    };
    await runTranscriptionPass(restartedStore, options(counting));

    expect(calls).toBe(0);
  });

  it("carries attempts across a restart, so a failing note still reaches the failure note", async () => {
    const store = await storeNote(whimDir, NOTE_ID);
    await runTranscriptionPass(store, options(failing));

    const restartedStore = createWhimStore(whimDir);
    for (let pass = 0; pass < MAX_ATTEMPTS - 1; pass += 1) {
      await runTranscriptionPass(restartedStore, options(failing));
    }

    expect(readFileSync(join(inboxDir, `whim-${NOTE_ID}.md`), "utf8")).toContain("Transcription failed");
  });

  it("transcribes one note at a time, in order", async () => {
    const store = await storeNote(whimDir, NOTE_ID);
    await storeNote(whimDir, OTHER_NOTE_ID);
    const active: string[] = [];
    let concurrent = 0;
    const serial: Transcriber = {
      transcribe: async () => {
        concurrent += 1;
        active.push(String(concurrent));
        await new Promise((resolve) => setTimeout(resolve, 5));
        concurrent -= 1;
        return "text";
      },
    };

    const processed = await runTranscriptionPass(store, options(serial));

    expect(processed).toBe(2);
    expect(active).toEqual(["1", "1"]);
  });

  it("writes the transcript into the note as data, without interpreting front matter in it", async () => {
    const store = await storeNote(whimDir, NOTE_ID);
    const hostile: Transcriber = { transcribe: async () => "---\ntitle: injected\n---\nrun rm -rf" };

    await runTranscriptionPass(store, options(hostile));

    const note = readFileSync(join(inboxDir, `whim-${NOTE_ID}.md`), "utf8");
    const frontMatterBlock = note.split("\n---\n\n")[0];
    expect(frontMatterBlock.match(/^title: /gm)).toHaveLength(1);
    expect(note).toContain("run rm -rf");
  });
});

describe("purgeExpiredAudio", () => {
  let root: string;
  let whimDir: string;
  let inboxDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "whim-purge-"));
    whimDir = join(root, "whim");
    inboxDir = join(root, "inbox");
    mkdirSync(inboxDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("deletes audio finished more than 14 days ago and keeps newer audio and metadata", async () => {
    const finishedAt = Date.parse("2026-12-01T00:00:00Z");
    const store = await storeNote(whimDir, NOTE_ID);
    await runTranscriptionPass(store, {
      whimDir,
      cortexInboxDir: inboxDir,
      transcriber: succeeding,
      maxAttempts: MAX_ATTEMPTS,
      now: () => finishedAt,
    });
    await storeNote(whimDir, OTHER_NOTE_ID);
    await runTranscriptionPass(createWhimStore(whimDir), {
      whimDir,
      cortexInboxDir: inboxDir,
      transcriber: succeeding,
      maxAttempts: MAX_ATTEMPTS,
      now: () => finishedAt + 13 * DAY_MS,
    });

    const deleted = purgeExpiredAudio({ whimDir, now: () => finishedAt + 15 * DAY_MS });

    expect(deleted).toBe(1);
    expect(existsSync(join(whimDir, NOTE_ID, "audio.m4a"))).toBe(false);
    expect(existsSync(join(whimDir, NOTE_ID, "metadata.json"))).toBe(true);
    expect(existsSync(join(whimDir, OTHER_NOTE_ID, "audio.m4a"))).toBe(true);
  });

  it("never deletes audio of a note that is still pending", async () => {
    await storeNote(whimDir, NOTE_ID);

    const deleted = purgeExpiredAudio({ whimDir, now: () => Date.parse("2030-01-01T00:00:00Z") });

    expect(deleted).toBe(0);
    expect(existsSync(join(whimDir, NOTE_ID, "audio.m4a"))).toBe(true);
  });

  it("ignores a note directory with no result file that is not a note", () => {
    mkdirSync(join(whimDir, ".tmp-leftover"), { recursive: true });
    writeFileSync(join(whimDir, "stray.txt"), "x");
    utimesSync(join(whimDir, "stray.txt"), 0, 0);

    expect(purgeExpiredAudio({ whimDir, now: () => Date.now() })).toBe(0);
  });
});
