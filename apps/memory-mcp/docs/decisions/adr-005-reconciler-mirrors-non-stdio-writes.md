---
title: ADR-005 — A reconciler mirrors non-stdio writes to CONTEXT
status: accepted
date: 2026-08-27
---

# ADR-005: A reconciler mirrors non-stdio writes to CONTEXT

## Context

[ADR-002](adr-002-mcp-dual-write-path.md) established the dual-write path: `memory_remember`
and `memory_forget` write the authoritative store first, then produce a best-effort disk
mirror under `~/CONTEXT/02.MEMORY/`. Its decision 1 scoped that side effect to the **stdio**
transport only, and was explicit that this is not a temporary limitation:

> The mirror write is registered only in `src/index.ts` (stdio), never `src/worker.ts` (CF
> Workers) — same precedent as `registerSessionIndexTools`: CF Workers has no filesystem
> access to write `~/CONTEXT` at all, so the asymmetry is **structural, not a choice to
> revisit later**.

That reasoning still holds, and this ADR does not dispute it. A Cloudflare Worker has no
filesystem and no git binary, and a mirror write is not merely a file write — it writes the
memory file, updates one or more theme index files (per
[ADR-003](adr-003-mirror-theme-index-write-target.md)), takes a create-exclusive lockfile
because git has no mutex for concurrent commits in one checkout, then commits and pushes to
`main` behind a branch guard.

What has changed is the **set of writers**. ADR-002 was written when the only client that
mattered was a local stdio process, so "stdio-only mirror" and "every write gets mirrored"
were the same statement. Two developments break that equivalence:

- argus#252 routes stdio itself through the
  Worker data plane. Its user stories keep the mirror alive for stdio — a local process is
  still in the loop to do the filesystem work — but the store is no longer reached only by
  processes that have a filesystem.
- argus#303 introduces `apps/vault-agent`, an
  Obsidian plugin running on Windows that writes memory over **HTTP to the Worker**, with no
  local stdio process anywhere in the path. It is also configured for automatic fact
  extraction, so it writes unattended and at volume.

The consequence is concrete: a memory written by any non-stdio client lands in the
authoritative store and **nowhere else** — no `~/CONTEXT/02.MEMORY/<type>_<slug>.md`, no theme
index line, no commit, no push. This is the mirror image of the failure ADR-002 was partly
written to prevent. There, a hand-edited mirror file left a ghost entry the authoritative
store could not see. Here, a Worker write leaves entries the file-based index — and every
file-based reader, including plain `grep` over the vault and the `SessionStart` sync — cannot
see.

Three options were considered and rejected:

- **Give the Worker mirror-writing capability.** Not available: no filesystem, no git. Any
  version of this is really "dispatch the work to something that has them", which is the
  chosen option wearing a disguise, plus a queue.
- **Route non-stdio writes back through a local stdio process.** Re-introduces a dependency on
  a specific machine being up for the *write* path, which is exactly what choosing an HTTP
  transport was meant to avoid.
- **Redefine the mirror as reconstructable on demand** via `memory_snapshot`. Simplest, but the
  mirror stops being a live git-tracked artefact, and file-based recall, the `SessionStart`
  sync and grep-the-vault all quietly change meaning.

## Decision

Add a **store→files reconciler** as a third write leg, complementing the two ADR-002 defines.
It is the symmetric counterpart to the existing files→store sync (`sync-files-to-supabase`):
it reads rows written since it last ran and materialises the mirror files, index lines and
commit that a non-stdio write could not produce.

1. **It runs where a filesystem and git exist** — on WSL2, against the `~/CONTEXT` checkout. It
   reuses the existing mirror machinery unchanged: the same path and slug mapping, the same
   theme-index targets from ADR-003, the same lockfile, and the same branch guard that refuses
   to push from a branch other than `main`. The risky parts are already written and already
   survive concurrent sessions; this leg supplies rows to them, not a second implementation.

2. **It reconciles deletions as well as writes.** A `memory_forget` through the Worker orphans a
   mirror file exactly as a write omits one. `deleteContextMirror` already exists for this.

3. **It is triggered twice over:** by the `SessionStart` hook, preserving the property that a
   session begins with disk in step with the store; and by a `systemd --user` timer on the
   order of every 15–30 minutes, catching writes made while no Claude Code session is running
   at all. A user unit is sufficient — this needs no root.

4. **One commit per run**, batching whatever accumulated since the last run. Automatic fact
   extraction can produce many rows in a short window, and a commit per memory would turn that
   into commit spam against the CONTEXT repository.

5. **Change detection uses `updated_at` against a durable last-run marker**, following the
   pattern already established by the CONTEXT import state file rather than inventing a new
   one.

6. **Provenance is carried as a tag, not a schema change.** Clients stamp a `source:` tag
   (`source:vault-agent`, `source:claude-code`, …); existing tag filtering already selects on
   it. Because tags are free-form and nothing enforces that a writer sets one, **the reconciler
   stamps a default `source:` on any row arriving without one** — it already has to touch every
   new row, so it is the natural place to close that gap.

ADR-002 is **amended, not superseded**. Its decisions 1–5 stand as written; its decision 1 is
narrowed in scope from "the mirror is stdio-only" to "the *synchronous* mirror is stdio-only,
and everything else is reconciled after the fact."

## Consequences

The mirror stops being a property of one transport and becomes a property of the store. Any
client that can reach the store — today the Worker, tomorrow whatever else — gets a mirror
without needing a filesystem, and without each new client re-solving the problem.

The mirror becomes **eventually consistent** rather than synchronous for non-stdio writes.
Between a Worker write and the next reconciler run, the store and disk disagree, bounded by
the timer interval. Anything reading the vault's files during that window sees stale content.
This is a real weakening of ADR-002's guarantee and is accepted deliberately: the alternative
is no mirror at all for those writes.

The reconciler becomes a component that can fail silently. If its timer unit is not running,
writes accumulate in the store and never reach disk, and nothing surfaces that. Its own health
therefore needs to be observable — a last-run timestamp that can be inspected is the minimum,
and the durable marker from decision 5 already provides the raw material.

Idempotency and conflict handling are left to implementation and are genuinely non-trivial: a
mirror file may have been hand-edited between runs, which is precisely the ghost-entry failure
mode that motivated ADR-002 in the first place. The reconciler must not silently clobber such
an edit, and must not loop re-writing a file it has already reconciled.

Two follow-ups fall out. `argus#252`'s cutover design should account for non-stdio writers
rather than assuming stdio is the only client with mirror obligations — already cross-referenced
on that issue. And the `source:` tag convention needs recording in `docs/CONVENTIONS.md`
alongside the existing type taxonomy, so writers know to set it and readers know to expect it.

## Addendum — 2026-09-25

The second development listed under Context, `apps/vault-agent` writing memory over HTTP to
the Worker, **has not happened**. Measured 2026-09-13
(context#203): vault-agent's Memory v2
extraction ends at `FactStore.insert`, an `INSERT INTO facts` against a plugin-local sql.js
file (`{vault-parent}/.obsidian-agent/memory.db`). Nothing in `apps/vault-agent` calls
memory-mcp, and facts are stamped `source_interface: 'obsilo'`, not `source:vault-agent`.
No vault file carries that tag.

The ADR is annotated, not retracted, because the integration is **intended and unbuilt**.
argus#309 decided that vault-agent converges on
memory-mcp through the Worker, and argus#319
carries that as its remaining work, gated on the D1 cutover
(argus#367). The decision stands. What changes
is how to read it today: the reconciler currently has **no vault-agent rows to mirror**. Its
live justification is the Worker path in general, which becomes real at the #367 cutover, and
the `source:unknown` default stamp. The vault-agent leg joins when #319 lands. See
context#208.
