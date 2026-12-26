// Validation for the recall log's wire format (memory-mcp#20). The Worker is the last line
// before D1, so /api/logRecallEvents and /api/recallEvents check their bodies here.
import {
  DEFAULT_RECALL_QUERY_LIMIT,
  MAX_KEY_LENGTH,
  MAX_RECALL_EVENTS_PER_CALL,
  MAX_RECALL_QUERY_LIMIT,
  MAX_SESSION_ID_LENGTH,
  RECALL_EVENT_KINDS,
} from "../constants.js";
import type { RecallEventInput, RecallEventKind, RecallUsageQuery } from "../types.js";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function isKind(value: unknown): value is RecallEventKind {
  return typeof value === "string" && (RECALL_EVENT_KINDS as readonly string[]).includes(value);
}

export function parseRecallEvents(raw: unknown): Parsed<RecallEventInput[]> {
  if (!Array.isArray(raw)) return { ok: false, error: "events must be an array" };
  if (raw.length > MAX_RECALL_EVENTS_PER_CALL) {
    return { ok: false, error: `at most ${MAX_RECALL_EVENTS_PER_CALL} events per call` };
  }
  const events: RecallEventInput[] = [];
  for (const [index, item] of raw.entries()) {
    const event = (item ?? {}) as Record<string, unknown>;
    const { memory_key, session_id, kind } = event;
    if (typeof memory_key !== "string" || memory_key.length === 0 || memory_key.length > MAX_KEY_LENGTH) {
      return { ok: false, error: `events[${index}].memory_key must be a string of 1-${MAX_KEY_LENGTH} characters` };
    }
    if (typeof session_id !== "string" || session_id.length === 0 || session_id.length > MAX_SESSION_ID_LENGTH) {
      return { ok: false, error: `events[${index}].session_id must be a string of 1-${MAX_SESSION_ID_LENGTH} characters` };
    }
    if (!isKind(kind)) {
      return { ok: false, error: `events[${index}].kind must be one of ${RECALL_EVENT_KINDS.join(", ")}` };
    }
    events.push({ memory_key, session_id, kind });
  }
  return { ok: true, value: events };
}

export function parseRecallQuery(raw: unknown): Parsed<RecallUsageQuery> {
  const body = (raw ?? {}) as Record<string, unknown>;
  const query: RecallUsageQuery = {};
  if (body.memory_key !== undefined) {
    if (typeof body.memory_key !== "string" || body.memory_key.length === 0) return { ok: false, error: "memory_key must be a non-empty string" };
    query.memory_key = body.memory_key;
  }
  if (body.session_id !== undefined) {
    if (typeof body.session_id !== "string" || body.session_id.length === 0) return { ok: false, error: "session_id must be a non-empty string" };
    query.session_id = body.session_id;
  }
  if (body.kind !== undefined) {
    if (!isKind(body.kind)) return { ok: false, error: `kind must be one of ${RECALL_EVENT_KINDS.join(", ")}` };
    query.kind = body.kind;
  }
  if (body.since !== undefined) {
    if (typeof body.since !== "string" || Number.isNaN(Date.parse(body.since))) return { ok: false, error: "since must be an ISO timestamp" };
    query.since = new Date(body.since).toISOString();
  }
  if (body.limit !== undefined) {
    if (!Number.isInteger(body.limit) || (body.limit as number) < 1 || (body.limit as number) > MAX_RECALL_QUERY_LIMIT) {
      return { ok: false, error: `limit must be an integer from 1 to ${MAX_RECALL_QUERY_LIMIT}` };
    }
    query.limit = body.limit as number;
  } else {
    query.limit = DEFAULT_RECALL_QUERY_LIMIT;
  }
  return { ok: true, value: query };
}
