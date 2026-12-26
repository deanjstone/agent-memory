---
title: ADR-002 — MCP write path dual-writes to Supabase and the CONTEXT disk mirror
status: accepted
date: 2026-08-01
accepted: 2026-08-17   # promoted in place — shipped, deployed, and partially superseded by ADR-003
amended: 2026-09-06    # frontmatter shape only — `metadata.type` became a top-level `type` (context#161)
---

# ADR-002: MCP write path dual-writes to Supabase and the CONTEXT disk mirror

> Type values amended by context#204 (2026-09-30): see CONVENTIONS.md.

## Context

`/memorise` and `/save-session` (argus-config skills) currently write memory files straight
to disk at `~/CONTEXT/02.MEMORY/*.md` with no git operation at all — not even a direct
commit. This has caused two concrete failures (2026-07-16, see #35):

1. **Silent revert / apparent data loss** — a disk write with no commit has no undo.
2. **Concurrent-session collision** — two Claude Code sessions running `/memorise`
   around the same time both read-modify-wrote `MEMORY.md` with no coordination;
   whichever wrote last silently clobbered the other's changes.

Separately, disk → Supabase sync currently only runs at `SessionStart`
(`sync-files-to-supabase.ts`), so a memory written mid-session is invisible to
`memory_recall`/`memory_search` until the next session starts.

`#43` (engine/content repo split) resolved the broader architecture question and made
three decisions this ADR builds directly on:

- Supabase becomes the sole authoritative read path; the MCP server is the only writer.
- CONTEXT's disk mirror drops the branch+PR-per-edit ceremony *for writes that go through
  the new MCP write path* — this is an explicit, already-approved carve-out from
  `example_branch_pr_rule`, scoped to this one write path. It does not
  retroactively relax any other class of edit to CONTEXT (docs, unrelated files, or the
  *old* direct-disk-write behavior in `/memorise`/`/save-session`, which stays governed
  by the standing branch+PR rule until `argus-config#106` retires it).
- `#46` (merged) gives the memory-type taxonomy (`user`/`feedback`/`project`/`reference`,
  file frontmatter, `MEMORY.md` index format) a canonical home in
  `docs/CONVENTIONS.md`. This ADR's disk-mirror writer must produce output conforming to
  that spec.

### A schema gap this ADR has to resolve

The existing Supabase `memories` table and MCP tool contract (`memory_remember`) use a
namespaced-key + free-tag convention (`README.md`: `project/foo/bar`,
`conventions/topic`, `context/aspect`, `personal/topic`) that predates `CONVENTIONS.md`
and doesn't line up with it. `CONVENTIONS.md`'s four types (`user`/`feedback`/`project`/
`reference`) are a different taxonomy from the four first-tag categories
(`project`/`conventions`/`context`/`personal`) currently used for Supabase tag-grouping.
There's no reliable automatic mapping between them (e.g. a `conventions` tag doesn't map
cleanly to either `feedback` or `reference`).

Reconciling *existing* Supabase rows against the new taxonomy is out of scope here — that
content-level backfill is `#47`'s job, importing directly from CONTEXT's on-disk
frontmatter (which already carries the correct `type`), not by inferring it from old
tags. This ADR only has to make *new* writes, from this point forward, conform.

## Decision

### 1. Scope: `memory_remember` and `memory_forget`, stdio transport only

Only these two tools get a disk-mirror side effect. `memory_snapshot`/`memory_list`/
`memory_search`/`memory_recall` are read paths and are unaffected. The mirror write is
registered only in `src/index.ts` (stdio), never `src/worker.ts` (CF Workers) — same
precedent as `registerSessionIndexTools`: CF Workers has no filesystem access to write
`~/CONTEXT` at all, so the asymmetry is structural, not a choice to revisit later.

### 2. Supabase write, then best-effort disk mirror — never the reverse

Supabase is the authoritative store, so it's written first and its success/failure is
what the tool call reports. If the disk-mirror step fails after a successful Supabase
write, the tool call still succeeds — the data isn't lost — but the result includes a
`mirror_status: "failed"` field and a message describing why, so the caller sees a loud
signal rather than silent drift. It is never acceptable to fail the whole call over a
disk/git problem when Supabase already has the write.

This also resolves the original stale-read complaint in `#35` for anything written via
these tools: the Supabase write is synchronous and immediate inside the tool call itself
(it always has been — `upsertMemory`/`deleteMemory` write directly), so
`memory_recall`/`memory_search` see it right away. The `SessionStart`-only sync staleness
only remains a problem for content edited by hand directly on disk, which is exactly what
`argus-config#106` eliminates by routing `/memorise`/`/save-session` through this path.

### 3. Add a `type` column; extend `memory_remember`'s input, optionally for now

Add `type text` (enum `user`/`feedback`/`project`/`reference`, nullable) to the
`memories` table via migration. `memory_remember` gains an optional `type` parameter.
It's optional rather than required because existing callers (`/memorise`,
`/save-session`, in argus-config, pre-`#106`) don't pass it yet, and there are already
existing Supabase rows with no `type` — forcing it now would break current tool use for
no benefit. When `type` is omitted, the disk-mirror step is skipped entirely (Supabase
gets the write, no `CONTEXT` file is produced) — a partial mirror with guessed types is
worse than no mirror, and the guess would immediately violate `CONVENTIONS.md`, whose
whole point was giving this taxonomy a single canonical, intentional source. Once
`argus-config#106` lands and every real caller passes `type`, a follow-up can make the
parameter required.

### 4. Deterministic key → CONTEXT file mapping

Given `type` is present:

- **File path:** `~/CONTEXT/02.MEMORY/<type>_<slug>.md`, where `<slug>` is the memory
  key's last path segment, kebab-cased (matches the existing file-naming pattern already
  in use, e.g. `example_external_secret_rule.md`).
- **Frontmatter:** `name: <type>_<slug>`, `description: <first line of content, or an
  explicit description arg if the tool call provides one>`, `metadata.type: <type>`, per
  `CONVENTIONS.md`.
  > **Amended 2026-09-06 (context#161):**
  > the shape is now a flat top-level `type: <type>`, not `metadata.type`. Nothing else in
  > this decision changes — the dual-write path, lock, commit and push behaviour are as
  > described. Left in place rather than rewritten: an ADR is a log of what was decided when.
- **Content body:** the memory's `content` as given — no reformatting into the
  `**Why:**`/`**How to apply:**` template; that structure is a convention for
  *callers* to follow when composing content, not something the write path enforces or
  rewrites.

### 5. `MEMORY.md` index: append under a coarse per-type heading, not the full thematic taxonomy

The real `MEMORY.md` today groups entries under ~15 hand-curated thematic headings
(`## Argus system`, `## Windows & WSL2`, etc.) that don't derive from `type` or any other
field the tool call has. Auto-placing a new entry into the *correct* thematic section
isn't something this write path can do reliably. Instead: new entries are appended under
a fixed heading per type (`## Unfiled — user`, `## Unfiled — feedback`, etc.), added to
the end of `MEMORY.md` if not already present. Moving an entry into its proper thematic
section stays a manual/periodic curation step, same as today — this ADR doesn't change
that workflow, only guarantees new entries are never silently missing from the index.

> **Superseded by [ADR-003](adr-003-mirror-theme-index-write-target.md):** once the vault
> was hand-migrated to one index file per theme (`context#109`), root `MEMORY.md` became
> title-only and this "fixed heading in root MEMORY.md" behavior no longer matches its
> shape. ADR-003 replaces this decision only — the rest of this ADR (1–4, 6, 7) still
> applies as written.

### 6. Git mechanics: direct commit to `main`, serialized by a lock file, shell out to `git`

- Shell out to the user's own `git` (`child_process.execFile`) rather than embedding a
  JS git library or a GitHub API token — this reuses the SSH/credential setup already
  working for the user's interactive pushes, so no new secret is needed in the MCP
  server.
- Acquire an exclusive lock file (`~/CONTEXT/.mcp-memory-write.lock`, create-exclusive
  with a stale-lock timeout of 30s) before touching the working tree, held through
  stage → commit → push, released after. This is the piece that actually fixes the
  concurrent-session collision from `#35` — git has no built-in mutex for two processes
  committing in the same working tree, and multiple stdio server processes (one per open
  Claude Code session) are a real, not hypothetical, source of concurrent writers here.

  > **Amended by deanjstone/context#209.** The create-exclusive `.mcp-memory-write.lock`
  > excluded only other memory-mcp processes: kb-sync, the auto-commit hook and the
  > homelab runners ran git in the same checkout without reading it, and the 30s
  > staleness rule broke the lock of a holder that was merely slow (a fetch + push can
  > take longer). The mirror write and the reconciler now take the machine-wide vault
  > git lock instead — `${KB_GIT_LOCK:-~/.argus/kb-git.lock}`, flock(2), the same
  > lock every shell writer takes — via `src/services/vaultLock.ts`, held across the
  > whole fetch → write → commit → push → reveal sequence. There is no staleness rule:
  > the kernel releases the lock when its holder exits. `memory_remember`/`memory_forget`
  > wait up to 30s and then fail naming the lockfile; the reconciler waits up to 300s.
  > Requires `flock(1)` (util-linux) on PATH.
- Commit message: `memory: <type>/<key> via memory_remember` (or `memory_forget`).
  Direct commit to `main`, then `git push origin main` — implementing the branch+PR
  carve-out `#43` already approved for this specific path.
- On a non-fast-forward push rejection: `git pull --rebase origin main` once, retry the
  push once. If that still fails, leave the local commit in place (never discard it) and
  report `mirror_status: "failed"` with the reason — a human resolves it next time they're
  in CONTEXT. The Supabase write is already durable regardless.

### 7. `memory_forget` is symmetric

Delete the Supabase row first; on success, best-effort delete the corresponding
`02.MEMORY/<type>_<slug>.md` file and its `MEMORY.md` index line, same lock/commit/push
mechanics, same partial-failure reporting.

## Consequences

- New env var, stdio-only: `CONTEXT_VAULT_PATH` (default `~/CONTEXT`), read only by
  `src/index.ts`'s registration of the mirror-writing behavior — never referenced from
  `src/worker.ts`.
- Requires a Supabase migration adding `memories.type` (nullable enum). No backfill of
  existing rows happens as part of this work — that's `#47`.
- `memory_remember`/`memory_forget` callers that don't pass `type` get Supabase-only
  writes, silently no disk mirror — this is intentional (see Decision 3), but worth
  restating: until `argus-config#106` updates `/memorise`/`/save-session` to pass `type`,
  those two skills' *existing* direct-disk-write behavior is untouched by this ADR and
  keeps bypassing git entirely, exactly as today. This ADR only fixes the problem for
  callers going through the new path.
- `MEMORY.md`'s thematic organization gets a permanent "Unfiled" overflow area that
  needs periodic manual triage — an accepted trade-off rather than attempting (and
  inevitably getting wrong) automatic thematic placement.
- Introduces a hard runtime dependency on `git` being installed and the CONTEXT repo
  being an already-configured, push-capable clone at `CONTEXT_VAULT_PATH` — if either is
  missing, disk-mirror writes fail closed (reported via `mirror_status`) while Supabase
  writes continue to succeed.
- Follow-up work this unblocks: `#47` (bulk-import existing CONTEXT content into
  Supabase, backfilling `type` from disk frontmatter) and `argus-config#106` (cut
  `/memorise`/`/save-session` over to call this path instead of writing disk directly).
