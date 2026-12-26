/**
 * recall-log.mjs (memory-mcp#20)
 * Posts "this session was shown these memories" events to the Worker's recall log
 * (POST /api/logRecallEvents), so the memory viewer can show "recalled in" for each memory.
 *
 * Plain .mjs, imported by list-memories-first-prompt.mjs: a hook cannot import the
 * TypeScript source. Never throws and never blocks a prompt for long: a hook that logs
 * is not worth a stalled session, so every failure comes back as { ok: false, reason }.
 * Only the Worker holds the log, so with no MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN
 * (the Supabase fallback) nothing is logged.
 */

const POST_TIMEOUT_MS = 3_000;

export async function postRecallEvents({ env, sessionId, keys, kind, fetchImpl = fetch }) {
  const baseUrl = env.MEMORY_WORKER_URL?.trim();
  const token = env.MEMORY_WORKER_TOKEN?.trim();
  if (!baseUrl || !token) return { ok: false, reason: "no Worker configured" };
  if (!sessionId || keys.length === 0) return { ok: false, reason: "nothing to log" };

  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/api/logRecallEvents`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ events: keys.map((memory_key) => ({ memory_key, session_id: sessionId, kind })) }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    return res.ok ? { ok: true } : { ok: false, reason: `Worker answered ${res.status}` };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
