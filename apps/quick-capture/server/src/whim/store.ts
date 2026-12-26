import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type WhimNoteToSave = {
  noteId: string;
  metadata: Record<string, unknown>;
  metadataBytes: Buffer;
  audio: Buffer;
};

export type WhimSaveResult = { duplicate: boolean };

export type WhimPendingNote = {
  noteId: string;
  metadata: Record<string, unknown>;
  audio: Buffer;
};

export type WhimStore = {
  save(note: WhimNoteToSave): Promise<WhimSaveResult>;
  listPending(): WhimPendingNote[];
};

const AUDIO_FILE = "audio.m4a";
const METADATA_FILE = "metadata.json";
const RESULT_FILE = "result.json";
const TEMP_PREFIX = ".tmp-";

function syncPath(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function isAlreadyPresent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EEXIST" || code === "ENOTEMPTY";
}

// One directory per Note: a Note is either fully present (audio and metadata
// fsynced, renamed into place) or absent. The rename is the atomic step that
// also deduplicates: a second rename onto an existing Note directory fails.
export function createWhimStore(directory: string): WhimStore {
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  return {
    async save(note) {
      const temporaryDirectory = join(directory, `${TEMP_PREFIX}${randomUUID()}`);
      const finalDirectory = join(directory, note.noteId);
      mkdirSync(temporaryDirectory, { mode: 0o700 });
      try {
        writeFileSync(join(temporaryDirectory, AUDIO_FILE), note.audio, { mode: 0o600 });
        writeFileSync(join(temporaryDirectory, METADATA_FILE), note.metadataBytes, { mode: 0o600 });
        syncPath(join(temporaryDirectory, AUDIO_FILE));
        syncPath(join(temporaryDirectory, METADATA_FILE));
        renameSync(temporaryDirectory, finalDirectory);
        syncPath(directory);
        return { duplicate: false };
      } catch (error) {
        rmSync(temporaryDirectory, { recursive: true, force: true });
        if (isAlreadyPresent(error)) return { duplicate: true };
        throw error;
      }
    },

    listPending() {
      return readdirSync(directory)
        .filter((entry) => !entry.startsWith(TEMP_PREFIX))
        .filter((entry) => !existsSync(join(directory, entry, RESULT_FILE)))
        .map((noteId) => {
          const noteDirectory = join(directory, noteId);
          return {
            noteId,
            metadata: JSON.parse(readFileSync(join(noteDirectory, METADATA_FILE), "utf8")) as Record<string, unknown>,
            audio: readFileSync(join(noteDirectory, AUDIO_FILE)),
          };
        });
    },
  };
}
