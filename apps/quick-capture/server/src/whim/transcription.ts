import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WhimPendingNote, WhimStore } from "./store.js";

export type Transcriber = {
  transcribe(audioPath: string): Promise<string>;
};

export type TranscriptionPassOptions = {
  whimDir: string;
  cortexInboxDir: string;
  transcriber: Transcriber;
  maxAttempts: number;
  now: () => number;
};

export type PurgeOptions = {
  whimDir: string;
  now: () => number;
};

const AUDIO_FILE = "audio.m4a";
const ATTEMPTS_FILE = "transcription.json";
const RESULT_FILE = "result.json";
const TEMP_PREFIX = ".tmp-";
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

type Attempts = { attempts: number };
type Result = { status: "transcribed" | "transcription-failed"; attempts: number; finished_at: number };

function readJson<T>(path: string): T | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
}

function readAttempts(noteDirectory: string): number {
  return readJson<Attempts>(join(noteDirectory, ATTEMPTS_FILE))?.attempts ?? 0;
}

function writeAttempts(noteDirectory: string, attempts: number): void {
  writeFileSync(join(noteDirectory, ATTEMPTS_FILE), JSON.stringify({ attempts }), "utf8");
}

function writeResult(noteDirectory: string, result: Result): void {
  writeFileSync(join(noteDirectory, RESULT_FILE), JSON.stringify(result), "utf8");
}

function text(metadata: Record<string, unknown>, key: string): string {
  const value = metadata[key];
  return typeof value === "string" ? value : "unknown";
}

// Front matter values are JSON strings, which YAML reads as quoted scalars, so a
// title or transcript cannot add keys to the note.
function frontMatter(lines: Array<[string, string]>): string {
  return ["---", ...lines.map(([key, value]) => `${key}: ${value}`), "---"].join("\n");
}

function writeInboxNote(
  inboxDir: string,
  note: WhimPendingNote,
  body: { status: string; transcript: string; attempts: number },
): void {
  const lines: Array<[string, string]> = [
    ["type", "voice-note"],
    ["status", body.status],
    ["title", JSON.stringify(text(note.metadata, "title"))],
    ["recorded_at", JSON.stringify(text(note.metadata, "created_at"))],
    ["source", JSON.stringify(text(note.metadata, "source"))],
    ["note_id", JSON.stringify(note.noteId)],
    ["attempts", String(body.attempts)],
  ];
  const content = `${frontMatter(lines)}\n\n${body.transcript}\n`;
  writeFileSync(join(inboxDir, `whim-${note.noteId}.md`), content, "utf8");
}

function failureText(attempts: number, noteDirectory: string): string {
  return [
    `Transcription failed after ${attempts} attempts.`,
    `The audio is kept at ${join(noteDirectory, AUDIO_FILE)} and is deleted 14 days after this note.`,
  ].join("\n\n");
}

async function transcribeOne(note: WhimPendingNote, options: TranscriptionPassOptions): Promise<void> {
  const noteDirectory = join(options.whimDir, note.noteId);
  const attempts = readAttempts(noteDirectory) + 1;
  writeAttempts(noteDirectory, attempts);

  try {
    const transcript = await options.transcriber.transcribe(join(noteDirectory, AUDIO_FILE));
    writeInboxNote(options.cortexInboxDir, note, { status: "transcribed", transcript, attempts });
    writeResult(noteDirectory, { status: "transcribed", attempts, finished_at: options.now() });
  } catch {
    if (attempts < options.maxAttempts) return;
    writeInboxNote(options.cortexInboxDir, note, {
      status: "transcription-failed",
      transcript: failureText(attempts, noteDirectory),
      attempts,
    });
    writeResult(noteDirectory, { status: "transcription-failed", attempts, finished_at: options.now() });
  }
}

// One note at a time, in the order the store lists them. A note that has not
// yet hit its attempt limit stays pending and is tried again on the next pass.
export async function runTranscriptionPass(store: WhimStore, options: TranscriptionPassOptions): Promise<number> {
  const pending = store.listPending();
  for (const note of pending) {
    await transcribeOne(note, options);
  }
  return pending.length;
}

// Deletes audio of notes whose transcription finished more than 14 days ago.
// Metadata and the result file stay, so the note keeps its record.
export function purgeExpiredAudio(options: PurgeOptions): number {
  let deleted = 0;
  for (const entry of readdirSync(options.whimDir)) {
    if (entry.startsWith(TEMP_PREFIX)) continue;
    const noteDirectory = join(options.whimDir, entry);
    if (!statSync(noteDirectory).isDirectory()) continue;
    const result = readJson<Result>(join(noteDirectory, RESULT_FILE));
    const audioPath = join(noteDirectory, AUDIO_FILE);
    if (!result || !existsSync(audioPath)) continue;
    if (options.now() - result.finished_at <= RETENTION_MS) continue;
    rmSync(audioPath, { force: true });
    deleted += 1;
  }
  return deleted;
}
