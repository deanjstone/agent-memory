import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import type { WhimStore } from "./store.js";

export type WhimReceiverOptions = {
  store: WhimStore;
  bearerToken: string;
  hmacSecret: string;
  now?: () => number;
};

const MAX_CLOCK_SKEW_SECONDS = 300;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const NOTE_EVENTS = new Set(["note.created", "configuration.test"]);
const SOURCES = new Set(["iphone", "apple_watch"]);

type Refusal = { status: number; message: string };

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function header(request: express.Request, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === "string" ? value : undefined;
}

function bearerRefusal(request: express.Request, expectedToken: string): Refusal | undefined {
  const presented = header(request, "authorization") ?? "";
  return constantTimeEqual(presented, `Bearer ${expectedToken}`)
    ? undefined
    : { status: 401, message: "bearer token refused" };
}

function clockRefusal(timestampHeader: string, nowSeconds: number): Refusal | undefined {
  const timestamp = Number(timestampHeader);
  if (!Number.isInteger(timestamp)) return { status: 401, message: "timestamp is not unix seconds" };
  return Math.abs(nowSeconds - timestamp) > MAX_CLOCK_SKEW_SECONDS
    ? { status: 401, message: "timestamp is more than five minutes off the clock" }
    : undefined;
}

function signatureRefusal(
  request: express.Request,
  secret: string,
  parts: { timestamp: string; noteId: string; attemptId: string; metadataSha: string; audioSha: string },
): Refusal | undefined {
  const signingText = [
    "v1",
    parts.timestamp,
    parts.noteId,
    parts.attemptId,
    parts.metadataSha,
    parts.audioSha,
  ].join("\n");
  const expected = `v1=${createHmac("sha256", secret).update(signingText, "utf8").digest("hex")}`;
  return constantTimeEqual(header(request, "x-whim-signature") ?? "", expected)
    ? undefined
    : { status: 401, message: "signature refused" };
}

async function readMultipart(
  request: express.Request,
  body: Buffer,
): Promise<{ metadataBytes: Buffer; audio: Buffer } | Refusal> {
  try {
    const form = await new Request("http://whim.invalid/receive", {
      method: "POST",
      headers: { "content-type": request.headers["content-type"] ?? "" },
      body: new Uint8Array(body),
    }).formData();
    const metadataPart = form.get("metadata");
    const audioPart = form.get("audio");
    if (!(metadataPart instanceof Blob) || !(audioPart instanceof Blob)) {
      return { status: 400, message: "multipart needs metadata and audio parts" };
    }
    return {
      metadataBytes: Buffer.from(await metadataPart.arrayBuffer()),
      audio: Buffer.from(await audioPart.arrayBuffer()),
    };
  } catch {
    return { status: 400, message: "body is not valid multipart" };
  }
}

function metadataRefusal(
  metadata: Record<string, unknown>,
  parts: { noteId: string; attemptId: string; audioSha: string; audioSize: number },
): Refusal | undefined {
  const audio = metadata.audio as { sha256?: unknown; size_bytes?: unknown } | undefined;
  const sound =
    metadata.schema_version === 1 &&
    NOTE_EVENTS.has(String(metadata.event)) &&
    metadata.note_id === parts.noteId &&
    metadata.attempt_id === parts.attemptId &&
    SOURCES.has(String(metadata.source)) &&
    audio?.sha256 === parts.audioSha &&
    audio?.size_bytes === parts.audioSize;
  return sound ? undefined : { status: 400, message: "metadata does not match the headers or audio" };
}

function sendRefusal(response: express.Response, refusal: Refusal): void {
  response.status(refusal.status).json({ error: refusal.message });
}

export function createWhimRouter(options: WhimReceiverOptions): express.Router {
  const router = express.Router();
  const nowSeconds = options.now ?? (() => Math.floor(Date.now() / 1000));

  router.post(
    "/",
    express.raw({ type: "multipart/form-data", limit: "32mb" }),
    async (request, response) => {
      const body = request.body;
      if (!Buffer.isBuffer(body)) {
        return sendRefusal(response, { status: 400, message: "body must be multipart/form-data" });
      }

      const bearer = bearerRefusal(request, options.bearerToken);
      if (bearer) return sendRefusal(response, bearer);

      const noteId = (header(request, "x-whim-note-id") ?? "").toLowerCase();
      const attemptId = (header(request, "x-whim-attempt-id") ?? "").toLowerCase();
      const timestamp = header(request, "x-whim-timestamp") ?? "";
      const metadataSha = (header(request, "x-whim-metadata-sha256") ?? "").toLowerCase();
      const audioSha = (header(request, "x-whim-audio-sha256") ?? "").toLowerCase();
      if (!UUID_PATTERN.test(noteId) || !UUID_PATTERN.test(attemptId)) {
        return sendRefusal(response, { status: 400, message: "note or attempt ID is not a UUID" });
      }
      if (!SHA256_PATTERN.test(metadataSha) || !SHA256_PATTERN.test(audioSha)) {
        return sendRefusal(response, { status: 400, message: "hash headers are not SHA-256" });
      }

      const clock = clockRefusal(timestamp, nowSeconds());
      if (clock) return sendRefusal(response, clock);

      const signature = signatureRefusal(request, options.hmacSecret, {
        timestamp,
        noteId,
        attemptId,
        metadataSha,
        audioSha,
      });
      if (signature) return sendRefusal(response, signature);

      const parts = await readMultipart(request, body);
      if ("status" in parts) return sendRefusal(response, parts);

      if (sha256Hex(parts.metadataBytes) !== metadataSha || sha256Hex(parts.audio) !== audioSha) {
        return sendRefusal(response, { status: 400, message: "part hash does not match its header" });
      }

      let metadata: Record<string, unknown>;
      try {
        metadata = JSON.parse(parts.metadataBytes.toString("utf8")) as Record<string, unknown>;
      } catch {
        return sendRefusal(response, { status: 400, message: "metadata is not JSON" });
      }
      const mismatch = metadataRefusal(metadata, { noteId, attemptId, audioSha, audioSize: parts.audio.length });
      if (mismatch) return sendRefusal(response, mismatch);

      response.setHeader("X-Whim-Note-ID", noteId);
      if (metadata.event === "configuration.test") {
        return response.json({ note_id: noteId, duplicate: false });
      }

      try {
        const result = await options.store.save({
          noteId,
          metadata,
          metadataBytes: parts.metadataBytes,
          audio: parts.audio,
        });
        return response.json({ note_id: noteId, duplicate: result.duplicate });
      } catch {
        return sendRefusal(response, { status: 503, message: "note could not be stored; retry" });
      }
    },
  );

  return router;
}
