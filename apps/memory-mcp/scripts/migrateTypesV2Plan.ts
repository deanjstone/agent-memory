// Plans the store half of the one-time v2 memory type migration (context#213).
// Pure: rows and the vault's identity map in, a list of row updates out. The
// I/O lives in migrate-memory-types-v2.ts.
//
// The vault is authoritative (context#153). Its migration renamed every memory
// page to <new_type>_<slug> and set `name:` to that stem; the store has to
// follow, because sync-files-to-supabase keys rows by frontmatter `name` — a
// row left on its old key would be soft-deleted and a typeless duplicate
// created under the new one.
//
// Store keys and page names have drifted apart over time (hyphens against
// underscores, path-like keys, type prefixes present on one side only), so a
// row is matched to a page in precedence tiers. An exact match always beats a
// derived one: `sample-elevated-shell` is one page's literal old `name` and
// another page's stem with its prefix stripped, and only the first is right.

export interface MapEntry {
  oldStem: string;
  oldName: string;
  newStem: string;
  newType: string;
}

export interface StoreRow {
  id: string;
  key: string;
  type: string | null;
  tags: string[];
  deleted: boolean;
}

export interface RowUpdate {
  id: string;
  fromKey: string;
  toKey: string;
  type: string;
  tags: string[];
}

export interface StorePlan {
  updates: RowUpdate[];
  // A live duplicate of a row that took its key: the same memory stored twice
  // under spellings of one name. Soft-deleted (reversible), never dropped.
  //
  // `parkKey` is where the twin moves before it is soft-deleted. Its tombstone
  // must not resolve to a page: the reconciler resolves tombstones through the
  // mirror's slug rule, which strips type prefixes and keeps only the last path
  // segment, so on its old key the twin's tombstone would find the page the
  // winning row owns — and delete it if the bodies hashed alike (ADR-006).
  softDeletes: { id: string; key: string; supersededBy: string; parkKey: string }[];
  // Legacy-typed rows with no page: re-typed by LEGACY_DEFAULT, key unchanged.
  unmatched: string[];
  // Re-keys refused because the target key is contested with no clear winner.
  conflicts: { toKey: string; keys: string[] }[];
  untouched: number;
}

const LEGACY_TYPES = new Set(["user", "feedback", "project", "reference"]);
// Only for rows no page accounts for. `reference` is also a v2 value.
const LEGACY_DEFAULT: Record<string, string> = { user: "fact", feedback: "pattern", project: "decision", reference: "reference" };
const TYPE_PREFIX = /^(fact|preference|pattern|decision|tension|question|methodology|reference|feedback|project|user)_/;

const lower = (s: string) => s.toLowerCase();
const norm = (s: string) => lower(s).replace(/-/g, "_");
const strip = (s: string) => norm(s).replace(TYPE_PREFIX, "");
const lastSegment = (s: string) => s.split("/").filter(Boolean).pop() ?? s;

// Handles for a page, per tier. Tier 0 is exact (case-insensitive only).
function pageHandles(entry: MapEntry): string[][] {
  return [
    [lower(entry.oldStem), lower(entry.oldName)],
    [norm(entry.oldStem), norm(entry.oldName)],
    [strip(entry.oldStem), strip(entry.oldName)],
  ];
}

// Candidate spellings of a row key, per tier.
function keyHandles(key: string): string[][] {
  const last = lastSegment(key);
  return [[lower(key)], [norm(key), norm(last)], [strip(key), strip(last)]];
}

function legacyTypeOf(row: StoreRow): string | null {
  if (row.type && LEGACY_TYPES.has(row.type)) return row.type;
  if (row.type) return null; // already v2
  return row.tags.find((t) => LEGACY_TYPES.has(t)) ?? null;
}

function retag(tags: string[], newType: string): string[] {
  return [newType, ...tags.filter((t) => !LEGACY_TYPES.has(t) && t !== newType)];
}

export function planStoreMigration(rows: StoreRow[], map: MapEntry[]): StorePlan {
  const tiers: Map<string, MapEntry>[] = [new Map(), new Map(), new Map()];
  tiers.forEach((index, tier) => {
    const ambiguous = new Set<string>();
    for (const entry of map) {
      for (const handle of new Set(pageHandles(entry)[tier])) {
        const seen = index.get(handle);
        if (seen && seen.newStem !== entry.newStem) ambiguous.add(handle);
        index.set(handle, entry);
      }
    }
    for (const handle of ambiguous) index.delete(handle);
  });

  function match(key: string): { entry: MapEntry; tier: number } | null {
    const candidates = keyHandles(key);
    for (let tier = 0; tier < tiers.length; tier++) {
      for (const handle of candidates[tier]) {
        const entry = tiers[tier].get(handle);
        if (entry) return { entry, tier };
      }
    }
    return null;
  }

  const updates: RowUpdate[] = [];
  const unmatched: string[] = [];
  let untouched = 0;
  const wanted = new Map<string, { update: RowUpdate; tier: number; deleted: boolean }[]>();

  for (const row of rows) {
    const legacy = legacyTypeOf(row);
    if (!legacy) {
      untouched++;
      continue;
    }
    const hit = match(row.key);
    if (!hit) {
      const type = LEGACY_DEFAULT[legacy];
      updates.push({ id: row.id, fromKey: row.key, toKey: row.key, type, tags: retag(row.tags, type) });
      unmatched.push(row.key);
      continue;
    }
    const update = { id: row.id, fromKey: row.key, toKey: hit.entry.newStem, type: hit.entry.newType, tags: retag(row.tags, hit.entry.newType) };
    updates.push(update);
    if (update.toKey !== update.fromKey) {
      wanted.set(update.toKey, [...(wanted.get(update.toKey) ?? []), { update, tier: hit.tier, deleted: row.deleted }]);
    }
  }

  // Keys held by rows that are not moving off them.
  const moving = new Set([...wanted.values()].flat().map((c) => c.update.fromKey));
  const held = new Set(rows.map((r) => r.key).filter((k) => !moving.has(k)));

  const softDeletes: StorePlan["softDeletes"] = [];
  const conflicts: StorePlan["conflicts"] = [];
  for (const [toKey, claimants] of wanted) {
    const live = claimants.filter((c) => !c.deleted);
    const pool = live.length > 0 ? live : claimants;
    const best = Math.min(...pool.map((c) => c.tier));
    const top = pool.filter((c) => c.tier === best);
    const winner = top.length === 1 && !held.has(toKey) ? top[0] : null;

    if (!winner) conflicts.push({ toKey, keys: claimants.map((c) => c.update.fromKey) });
    for (const c of claimants) {
      if (c === winner) continue;
      c.update.toKey = c.update.fromKey;
      if (winner && !c.deleted) {
        const parkKey = `v2-duplicate-${c.update.id}-${c.update.fromKey.replace(/\//g, "-")}`;
        softDeletes.push({ id: c.update.id, key: c.update.fromKey, supersededBy: toKey, parkKey });
      }
    }
  }

  return { updates, softDeletes, unmatched, conflicts, untouched };
}
