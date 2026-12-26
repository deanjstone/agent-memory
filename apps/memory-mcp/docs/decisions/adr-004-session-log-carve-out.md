---
title: ADR-004 — Session logs commit straight to main, like the MCP write path
status: accepted
date: 2026-08-17
context: ~/CONTEXT/02.MEMORY/sessions/ writes by the memorise/save-session skills
extends: adr-002   # widens decision 3's carve-out to one further class of write
---

# ADR-004: Session logs commit straight to `main`, like the MCP write path

## Context

ADR-002 carved `memory_remember`/`memory_forget` writes out of the standing
branch+PR rule for `~/CONTEXT`, and scoped that carve-out deliberately narrowly:
"every other CONTEXT edit — vault docs, unrelated files, or hand-editing a
memory file — still needs branch + PR."

Session logs sit awkwardly against that line. The `memorise` skill writes one
to `02.MEMORY/sessions/YYYY-MM-DD-<label>.md` at the end of a session, and says
outright that this step "still writes directly to disk" — because a session log
is freeform prose, not a `memory_remember` key/value row, so it can't go through
the MCP write path at all. Read literally, the skill and CONVENTIONS.md
contradicted each other: one said write it directly, the other said any non-MCP
CONTEXT edit needs a branch and a PR.

The contradiction surfaced 2026-08-17 when a `/memorise` run opened a PR for its
session log to satisfy the standing rule — and the resulting vault branch then
caused a *separate* bug, because `memory_remember`'s mirror commits to whatever
branch is checked out (fixed in argus#293). Honouring the stricter reading made
things actively worse.

## Decision

**Session logs commit straight to `main`, no branch and no PR** — the same
carve-out ADR-002 gave the MCP write path, extended to this one further class of
write. ADR-002's scoping sentence is amended to name session logs alongside
`memory_remember`/`memory_forget`.

The two reasons the branch+PR rule exists for `~/CONTEXT` (ADR-002's Context
section) neither apply here:

1. **Silent revert / data loss** — a disk write with no commit has no undo. A
   session log *is* committed; that was never the gap.
2. **Concurrent-session collision** — two sessions read-modify-writing
   `MEMORY.md` clobber each other. A session log is a **new file** on a
   date-plus-label path, appended to nothing and shared with nothing. There is
   no index to race on.

Nothing else moves. Vault docs, `MEMORY.md` edits by hand, and any hand-edit of
a memory mirror file all still require branch + PR.

## Consequences

- The `memorise`/`save-session` skills' "writes directly to disk" step is now
  correct as written, and gains an explicit "commit to `main`" instruction so it
  isn't read as "leave it uncommitted".
- One less PR per session, and — more to the point — no reason for a session to
  put the vault on a branch at all, which is the condition that triggered
  argus#293. Keeping `~/CONTEXT` on `main` becomes the normal state rather than
  something a session has to remember to restore.
- The carve-out is now a list of two rather than a single path, so it needs
  stating as a list. If a third class ever wants in, that is another ADR, not a
  quiet widening — the default for anything not named here stays branch + PR.
