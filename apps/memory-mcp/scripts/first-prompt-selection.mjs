/**
 * first-prompt-selection.mjs (memory-mcp#116)
 * Pure selection for the first-prompt hook (list-memories-first-prompt.mjs): which memories it shows,
 * in what order, within one total. Plain .mjs so the hook can import it, and so the tests can too.
 *
 * Order: critical (always shown, as before), then the pinned set from first-prompt-pins.json, then the
 * most recently updated. A memory is shown once, in the first section that takes it.
 */

/**
 * Reads the pinned keys from the pins file's text. Throws on anything that is not a list of keyed pins,
 * so a broken file is caught by loadPinnedKeys and the hook falls back to recent-only.
 */
export function parsePinnedKeys(text) {
  const parsed = JSON.parse(text);
  if (!parsed || !Array.isArray(parsed.pins)) {
    throw new Error('first-prompt-pins.json: expected a "pins" array');
  }
  const keys = [];
  for (const pin of parsed.pins) {
    if (typeof pin?.key !== "string" || pin.key.trim() === "") {
      throw new Error('first-prompt-pins.json: every pin needs a non-empty "key"');
    }
    if (!keys.includes(pin.key)) keys.push(pin.key);
  }
  return keys;
}

/**
 * Loads the pinned keys through readText (the hook passes a file read). Never throws: an unreadable or
 * invalid file gives no pins and the reason, so the hook shows recent memories only.
 */
export function loadPinnedKeys(readText) {
  try {
    return { keys: parsePinnedKeys(readText()) };
  } catch (err) {
    return { keys: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Picks the rows to show. critical is never capped (as before); pinned and recent fill what the cap
 * leaves, in that order. Rows are already in the order to show them.
 */
export function selectFirstPromptMemories({ critical, pinned, recent, cap }) {
  const current = (memory) => {
    const status = memory.status?.toLowerCase();
    if (["stale", "superseded", "deprecated"].includes(status)) return false;
    if (memory.stale_after == null || memory.stale_after === "") return true;
    const staleAt = Date.parse(memory.stale_after);
    return Number.isFinite(staleAt) && Date.now() < staleAt;
  };
  critical = critical.filter(current);
  pinned = pinned.filter(current);
  recent = recent.filter(current);

  const shownKeys = new Set();
  const take = (rows, limit) => {
    const picked = [];
    for (const memory of rows) {
      if (picked.length >= limit) break;
      if (shownKeys.has(memory.key)) continue;
      shownKeys.add(memory.key);
      picked.push(memory);
    }
    return picked;
  };

  const criticalShown = take(critical, Number.POSITIVE_INFINITY);
  const pinnedShown = take(pinned, Math.max(cap - criticalShown.length, 0));
  const recentShown = take(recent, Math.max(cap - criticalShown.length - pinnedShown.length, 0));
  return { critical: criticalShown, pinned: pinnedShown, recent: recentShown };
}
