---
title: ADR-006 — Reconciler deletion is gated on a tombstone, never on absence
status: accepted
date: 2026-09-10
---

# ADR-006: Reconciler deletion is gated on a tombstone, never on absence

## Context

[ADR-005](adr-005-reconciler-mirrors-non-stdio-writes.md) added a store→files reconciler as a
third write leg, and its decision 2 reads:

> **It reconciles deletions as well as writes.** A `memory_forget` through the Worker orphans a
> mirror file exactly as a write omits one. `deleteContextMirror` already exists for this.

Independently, context#160 decided that the
store must be rebuildable from disk, with the acceptance test "drop the store, rebuild from
disk, no loss." Deciding that made the file authoritative and the store an index, and it
declared a precedence rule against the reconciler:

> disk is authoritative, so files→store may delete rows, while the store→files reconciler may
> create files but **never** delete one to match the store.

That rule is carried into the implementation ticket
context#174 section D. Read literally, it
forbids exactly what ADR-005 decision 2 requires. Whichever of
argus#322 or context#174 was built first would
encode a rule the other prohibits.

Four facts, established before deciding, changed the shape of the problem:

- **The store records no path.** `migrations/0001_init.sql` gives `memories` an id, key,
  content, tags, type, timestamps and `deleted_at`. Nothing says where a memory's file lives.
- **`deleteContextMirror` computes the path rather than looking it up** — `path.join(memoryDir(),
  fileNameFor(type, key))`. Once context#155
  routes writes through `00.INBOX/` and a filing agent moves them anywhere, that derivation
  stops finding the file. ADR-005's "`deleteContextMirror` already exists for this" does not
  survive context#174.
- **Deletion is a soft delete.** `deleteMemory` sets `deleted_at` and leaves the row, so the
  store can distinguish a row that was never present from one explicitly killed at a known time.
- **The gap is live, not prospective.** `memory_forget` is registered on the shared tool surface
  in `src/tools/memory.ts`, so it is already reachable on the Worker's `/mcp` endpoint, and
  `/api/deleteMemory` reaches the same code. Both run with `mirrorEnabled` false. A forget
  through the Worker today soft-deletes the row and orphans the file.

The last two are what dissolve the contradiction. context#160's rule protects against a store
defect — a bad migration, a lost table, an errant tag filter — cascading into irreversible file
deletion across the vault. That is a rule about a row's **absence**. ADR-005's case is a
**tombstone**: a specific row that a caller explicitly asked to forget. The phrase "to match the
store" in context#160's own wording is already doing this work; it describes state-matching, not
acting on an instruction.

Alternatives considered and rejected. Making the reconciler strictly create-only would leave
`memory_forget` with no working path from any non-stdio client, which is a capability
`apps/vault-agent` needs. Having a tombstone strip the theme-index line without removing the
file would deliberately manufacture the orphan state that
context#154 made a hard lint failure, so the
lint and the reconciler would fight.

## Decision

**A tombstone authorises deletion; an absence never does.** ADR-005 decision 2 stands, narrowed:
the reconciler acts on rows whose `deleted_at` is set, and never infers a deletion from a row
it cannot find. context#174 section D's wording changes from "never delete a file" to "never
delete a file **on absence**."

The deletion path, in order:

1. **The file is found by its frontmatter `name`**, not by a computed path. The reconciler
   derives `<type>_<slug>` from the row exactly as `fileNameFor` does today, then finds the page
   whose `name` equals it, over the classified-memory candidate set (a memory page is one whose
   `type` holds a memory-enum value, per
   context#153, excluding gitignored paths).
   This replaces the computed path inside `deleteContextMirror` itself, so **both executors share
   one lookup** — the stdio path changes too. Every leaf memory file carries a `name` field and
   every value is unique, so the scan resolves correctly
   before context#174 lands and keeps working after it moves files.

2. **Zero matches means the tombstone is satisfied.** The marker advances and nothing is
   reported. This is the ordinary case rather than an edge case: a stdio forget deletes the file
   synchronously and tombstones the row, so the reconciler meets a tombstoned row with no file on
   every stdio-originated delete. Treating that as a fault would make the reconciler report
   constantly. **More than one match is a collision** — the row is skipped, both files are left
   alone, and it is surfaced.

3. **Exactly one match is deleted only if its content hash matches.** A mismatch means something
   outside the sanctioned write path touched the file, and the delete is refused. This is the
   guard ADR-005's Consequences section asked for in prose ("must not silently clobber such an
   edit") without specifying a mechanism.

4. **The hash is a new column, computed over the body below the frontmatter**, and every
   sanctioned writer maintains it. Frontmatter is excluded deliberately:
   context#149 found an unlocated writer
   retro-stamping frontmatter across the vault, and a whole-file hash would let it convert
   memories into permanent unexplained refusals. This creates a hard obligation on
   context#174's filing agent, which does not exist yet — if it moves a file without carrying
   the hash forward, every filed memory becomes a refusal.

5. **A refused row stays tombstoned**, its file intact, recorded as an unresolved conflict in the
   durable marker from ADR-005 decision 5. No new state file and no per-run alarm. Refusing to
   choose between an explicit forget and an unexplained edit is the only honest answer, and it
   should not become noise.

The reverse direction gets an explicit handshake, which is what context#160 identified as
missing. **The files→store reindex may absence-delete a row only if the reconciler's marker
shows that row was already processed.** Without this, a Worker write that has not yet been
reconciled is a row whose file is legitimately absent, and the reindex would delete it.

**The marker becomes a tracked file in the CONTEXT repository**, written inside the
one-commit-per-run of ADR-005 decision 4. It is currently repo-relative
(`CONTEXT_IMPORT_STATE_FILE = ".claude/mcp-memory/context-import-state.json"`) but has never
been committed, because `contextMirror.ts` stages `git add -- "02.MEMORY"` only. Committing it
rides on the git-add widening context#174 section A already requires, and gives the reconciler
the observable liveness signal ADR-005's Consequences section asked for: a marker that stops
advancing is visible in the repository history without inspecting the machine.

**argus#322 is built first, independently of context#174.** A name scan is a superset of the
computed path, so nothing in this ADR waits on the dissolution.

## Consequences

ADR-005 is **amended, not superseded**. Its decision 2 is narrowed from unconditional deletion
to tombstone-gated deletion, and its decision 5 gains two obligations: the marker is committed,
and it carries the unresolved-conflict list. Decisions 1, 3 and 4 stand as written.

**ADR-005's claim that no schema change is needed is now only half true.** Its decision 6 held
that provenance is a tag rather than a schema field, and that remains correct — the `source:`
tag is unchanged. But the hash guard needs a real column on `memories`, so this ADR does add a
migration. The two are separate concerns that ADR-005's wording ran together.

**This touches shipped stdio behaviour, not only new code.** Both `writeContextMirror` (to set
the hash) and `deleteContextMirror` (to look up by `name` instead of computing a path) change,
and every existing stdio client picks that up. The alternative — a second lookup implementation
for the reconciler — is the class of divergence this ADR exists to prevent, where the same
`memory_forget` produces different disk state depending on which client issued it.

**A component that does not exist acquires a requirement.** context#174's filing agent must
carry the content hash forward when it moves a file. This needs recording on that ticket's
section B rather than left to be rediscovered, because the failure is silent and total: a filing
agent that ignores the hash turns every filed memory into a permanent refusal, and the symptom
appears as deletions quietly not happening.

**The reconciler and the reindex are now coupled through the marker.** That is a deliberate
trade: it is the minimum state needed to make the two legs safe against each other, and it
reuses state ADR-005 already required rather than inventing a coordination mechanism. The cost
is that the marker is now load-bearing for correctness in both directions, so a corrupt or
missing marker must fail closed — no marker means no absence-deletion, not unrestricted
absence-deletion.

**Existing rows have no hash.** The migration cannot backfill one that means anything, since the
files may already have been edited. A row with no recorded hash must be treated as a refusal
rather than a match, so pre-existing memories cannot be deleted through the reconciler until
they are next written through a sanctioned path. This is deliberately the conservative
direction.

Two follow-ups. `docs/CONVENTIONS.md` needs the hash's scope and the sanctioned-writer
obligation recorded alongside the `source:` tag convention ADR-005 already left outstanding
there. And the unresolved-conflict count in the marker is a candidate for the SessionStart
carryover signal, which is the mechanism context#127 chose for surfacing exactly this shape of
waiting work — not specified here, because the signal's own design is owned elsewhere.

## Amendment — 2026-09-30: liveness moves to a per-machine heartbeat

Recorded for argus#394; the change itself
shipped in argus#430.

The Decision above claims the tracked marker is the reconciler's liveness signal: "a marker that
stops advancing is visible in the repository history". That held only because the marker carried
`lastRunAt`, which changed on every run. It was also the one field nothing reads to make a
decision, and it left every quiet run's working tree dirty. The dirty marker then blocked
`kb-sync`'s fast-forward (argus#429) and
the filing agent's merge for four days.

**`lastRunAt` leaves the marker.** It is written to a per-machine, untracked heartbeat at
`~/.argus/memory-reconcile-heartbeat.json` (override `CONTEXT_RECONCILE_HEARTBEAT_FILE`), and a
quiet run no longer rewrites the marker. Everything this ADR relies on stays tracked:
`lastUpdatedAt`, `lastDeletedAt`, `reconciledKeys` and `conflicts`. The reindex handshake and the
fail-closed rule are unchanged.

**What narrows is the liveness claim only.** A marker that stops advancing in history now means
"nothing to reconcile" as often as "not running". To tell whether the reconciler is alive,
inspect the heartbeat on the machine that runs it (WSL2). That is exactly what this ADR moved the
marker into the vault to avoid. It is accepted here because a tracked field that changes on
every run turns each quiet run into repository noise, and every other writer to the vault then
has to defend against it.

The `only_marker_dirty` guard in argus-config `hooks/kb-auto-commit.sh`
(argus-config#324) is **kept on
purpose** as belt-and-braces. It still covers a run whose commit is refused after the marker was
saved, and a marker written by a pre-#430 build.

## Amendment — 2026-10-18: bookkeeping waits for a write

Recorded for argus#772. A stdio
`memory_remember` commits its own page, so the next reconciler run finds the row in step and
only the marker moves. Committing that was 225 of 233 reconcile commits in a week, each a push
to context.

**A run that writes and deletes nothing no longer commits position alone.** The cursors,
`reconciledKeys` and `mirroredBodyHashes` for rows already in step are carried by the next
commit that writes, or committed on their own once a cursor is a day behind
(`CONTEXT_RECONCILE_BOOKKEEPING_MAX_AGE_MS`). A change to `conflicts`, and the one-time rescan's
seeding, are still committed at once. The marker stays tracked; it was not moved out of git,
because the reindex handshake and the fail-closed rule above read it from the vault.

The deferral only ever errs in the safe direction. Rows past the cursor are re-scanned every
run and stage nothing. A key not yet in `reconciledKeys` cannot be absence-deleted by the
reindex. A tombstone past `lastDeletedAt` is re-examined, which finds no file, or meets the
argus#720 touched-after-tombstone guard and refuses.

A commit that changes only the marker carries `[skip ci]`. No context workflow checks it:
Supabase sync is path-filtered to `02.MEMORY/*.md`, and the reachability lint already skips
reconciler pushes (context#266) — so before this, each still created a skipped run. A commit
that writes or deletes a page carries no `[skip ci]`.

## Amendment — 2026-10-19: untyped tombstones

Recorded for argus#762; owner decision
2026-10-18 (option 1 on that issue).

The Decision above finds a page by the `<type>_<slug>` it derives from the row. An untyped row
has no type, so the reconciler skipped every untyped tombstone. A page whose only store row was
an untyped stray then had no sanctioned removal: `memory_forget` on that row tombstones it
alone, the files→store sync never deletes (argus#739), and two such pages
(`pattern_sample`, `pattern_example_two`) sat in the vault and its indexes with the
sync skipping them as forgotten on every run.

**The reconciler handles an untyped tombstone under narrowed guards:**

1. **The page is found by `name == key` only.** The files→store sync keys a row by its page's
   `name`, so that is the one name the row can mean. No derived name and no store-key
   fallback. Zero matches satisfies the tombstone; more than one is `ambiguous`.
2. **The page's own frontmatter `type` must be a memory type** (`MEMORY_TYPE_VALUES`). It picks
   the candidate indexes the line is removed from. Anything else is refused as
   `not-a-memory`.
3. **The hash gate's expected value is `content_hash ?? hashMemoryBody(content)`.** This is the
   exception to "a row with no recorded hash is a refusal". It is not a backfill: the value is
   exactly what `upsertMemory` stamps for that content, computed from the body the store still
   holds, so it checks the page against the store's own content. A page edited in the vault
   still refuses as `hash-mismatch`, and a row with neither hash nor content refuses too.
4. **Any live row claiming the name stops the delete**: a live key equal to it, or a typed live
   row whose `<type>_<slug>` is it. The page is that memory's and stays. This is settled, not
   refused (argus#879): nothing is left for a person to decide, and a `name-claimed` refusal
   held for it never cleared, so the run only notes it in its warning. A store listing that
   may be truncated cannot rule a claimant out, so that case still refuses as `name-claimed`.
5. **Every other guard is unchanged**, the argus#720 touched-after-tombstone refusal included.
   Refusals go to the marker and heartbeat as before.

Typed tombstones are not affected: their lookup and their hash rule (recorded hash only) stand
as written above.

**One look back.** Every earlier build skipped untyped tombstones while the deletion cursor
moved on, so tombstones already behind it would never be examined. A marker without
`untypedTombstonesRescanned` makes the next run list every tombstone once and examine the
untyped ones behind the cursor — never the typed ones, which were settled or refused already.
The flag is then set and committed with the run, and stays unset while the listing may be
truncated.

Expected live effect once installed: both orphan pages and their index lines go in one
reconcile commit, and a `MEMORY_SYNC_DRY_RUN=1` sync shows `0 skipped as forgotten` for them.

## Amendment: carried deletion refusals are re-judged (argus#879)

A refusal is carried in the marker until a run settles it, but a tombstone behind the deletion
cursor was never examined again. A refusal whose cause had gone (the page deleted or renamed
away, the store row purged) therefore stood in the marker and the heartbeat for ever; three did,
two of them `name-claimed` on pages that belong to live memories.

1. **Every carried deletion refusal is re-run each run** against its tombstone, with the same
   guards, as a refused write is. It can delete nothing the first look would not have. A page
   that has gone makes the tombstone satisfied; a page that still differs keeps the refusal and
   its first-seen time.
2. **A carried key with no tombstone left in the store is settled.** There is nothing to refuse.
   This is concluded only from a tombstone listing that cannot have been cut short.
3. **A live claimant settles a `name-claimed`** (decision 4 above), so the two stale
   `name-claimed` refusals retire on the first run of a build with this amendment.

