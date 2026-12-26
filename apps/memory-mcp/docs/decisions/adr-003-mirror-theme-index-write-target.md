---
title: ADR-003 — CONTEXT mirror writes to theme index files, not root MEMORY.md
status: superseded
superseded_by: adr-009
date: 2026-08-10
context: memory_remember/memory_forget disk-mirror index write target
supersedes: adr-002   # partial — only decision 5 (index write target); the rest of ADR-002 is unchanged
---

# ADR-003: CONTEXT mirror writes to theme index files, not root MEMORY.md

## Context

ADR-002 decision 5 had `memory_remember`'s disk mirror append every new index
line under a fixed `## Unfiled — <type>` heading in root `~/CONTEXT/MEMORY.md`,
accepting a permanent "Unfiled" overflow area as a deliberate trade-off —
automatic placement into the vault's ~15 hand-curated thematic sections wasn't
something the write path could do reliably at the time.

Since then, `context#109` (referenced from `argus#196`) migrated the real
vault by hand: root `MEMORY.md` was split into one `02.MEMORY/_index-<slug>.md`
file per theme (`_index-example-theme-one.md`, `_index-homelab.md`, etc.), plus one
`_index-unfiled-<type>.md` file per memory type for whatever didn't get
filed into a theme (`_index-unfiled-feedback.md`,
`_index-unfiled-project.md`, `_index-unfiled-reference.md`). Root `MEMORY.md`
is now a **title-only index of index files** — one link per theme file, no
leaf memory links at all.

The write path built by ADR-002 was never updated for this — it still writes
straight to root `MEMORY.md`'s old `## Unfiled — <type>` structure, which no
longer matches the file's real shape. Any write via `memory_remember` would
reintroduce the exact per-entry leaf links the migration just removed.

## Decision

### 1. `memory_remember` gains an optional `topic` parameter

`topic` is an enum of the vault's known theme slugs (currently 11:
`example-theme-one`, `example-theme-two`, `example-theme-three`, `example-theme-four`,
`example-theme-five`, `example-theme-six`, `example-theme-seven`, `example-theme-eight`,
`example-theme-nine`, `example-theme-ten`, `homelab` — see
`CONTEXT_THEME_TOPICS` in `src/constants.ts`). This list is a snapshot of the
vault's current theme taxonomy, not dynamically discovered from disk — adding
a new theme to the vault means adding its slug/title to this list too. It's
only meaningful when `type` is also set, same gating as `description`.

### 2. Write target: theme index if `topic` given, type-scoped Unfiled index otherwise

- `topic` provided → append the index line to
  `02.MEMORY/_index-<topic>.md`, under that file's own `# <Title>` heading.
- `topic` omitted → append to `02.MEMORY/_index-unfiled-<type>.md` (creating
  it with a fresh `# Unfiled — <type>` heading if it doesn't exist yet, e.g.
  the first `user`-type memory ever mirrored).

Root `MEMORY.md` is **never written** by this path anymore — it stays exactly
what the migration made it, a title-only index of index files. This directly
supersedes ADR-002 decision 5's "fixed heading in root MEMORY.md" behavior;
every other decision in ADR-002 (Supabase-first, best-effort mirror, lock
file, git mechanics, `memory_forget` symmetry) is unchanged.

### 3. Re-remembering the same key strips its old index line first

A memory's topic can change between `memory_remember` calls on the same key
(or go from having one to not, or vice versa). Before writing the fresh line,
the write path checks every candidate index file the key could have
previously lived in (all 11 theme indexes plus its type's Unfiled index) and
removes any stale reference — cheap in the common case, since a file is only
read/rewritten if it actually contains the marker.

### 4. `memory_forget` stays symmetric without a schema change

`topic` isn't persisted anywhere (not in the Supabase `memories` row, not in
the mirror file's frontmatter) — `memory_forget` only ever receives a `key`.
Rather than adding a `topic` column to Supabase to track it, `memory_forget`
locates the line to remove by checking the same set of candidate index files
`memory_remember` would have considered for that memory's `type`. At most one
will actually reference the file being deleted, since decision 3 guarantees a
memory's index line lives in exactly one place at a time.

## Consequences

- `CONTEXT_THEME_TOPICS`/`CONTEXT_THEME_TOPIC_TITLES` in `src/constants.ts`
  is a hardcoded snapshot of the vault's theme taxonomy as of 2026-08-10.
  It will drift if the vault's themes are renamed, merged, or added to by
  hand — there's no dynamic discovery, so a future theme reorganization needs
  a matching code change here.
- No Supabase schema change — `topic` is a disk-mirror-only concept, not
  persisted to the `memories` table. This keeps the change scoped to the
  mirror write path, at the cost of `memory_forget` needing to search rather
  than look up directly.
- Existing callers that don't pass `topic` keep working unchanged — they now
  land in a theme-scoped Unfiled index (`_index-unfiled-<type>.md`) instead of
  root MEMORY.md, but the call shape and success/failure semantics are
  unchanged.
- The permanent "Unfiled" overflow area from ADR-002 still exists, just
  relocated to per-type files instead of a shared root section — still needs
  periodic manual triage, unchanged trade-off.
