---
title: ADR-009 — Memory membership is `topics:` frontmatter in a flat MEMORY/, with no theme indexes or inbox staging
status: accepted
date: 2026-10-22
context: context#316 (memory migration), decided in context#331
supersedes: adr-003, adr-008
amends: adr-002, adr-005, adr-007   # paths only; their decisions stand
---

# ADR-009: Memory membership is `topics:` frontmatter in a flat `MEMORY/`

## Context

The CONTEXT vault is being restructured into type folders (context#313): `MEMORY/`, `TOPICS/`,
`SESSIONS/`, `ISSUES/`, `SOURCES/`, `INBOX/`, `ARCHIVE/`. The folder is the type.

Memory's old shape was built around a navigation chain the mirror had to maintain by hand:
root `MEMORY.md` → `02.MEMORY/_index-<theme>.md` → leaf, with a fixed list of eleven themes
([ADR-003](adr-003-mirror-theme-index-write-target.md)), per-type Unfiled indexes, and root links the mirror
added and removed itself ([ADR-008](adr-008-mirror-keeps-index-placement-reachable.md)). Three
defects in a row (argus#464, #467, #470) came from that machinery, and it hard-coded the theme list
into the `memory_remember` schema. New memories were also staged in `00.INBOX/` for a daily filing
agent to move and index (context#155, #174 section A).

The owner's decision in context#331 removes the
reason for all of it: a theme and a topic are one concept; membership lives in the memory's own
frontmatter; hubs are generated.

## Decision

1. **Memory pages live flat in `MEMORY/`** (`MEMORY/<type>_<slug>.md`), replacing `02.MEMORY/`.
2. **Membership is `topics: [slug, …]` in the page's frontmatter**, a YAML block list written in the
   mirror's canonical key order (`name`, `description`, `type`, `topics`, `applies_to`, then keys the
   mirror does not manage). A topic is a free-form lowercase hyphenated slug (`homelab`,
   `ci-runners`), at most five per memory. The eleven old themes survive as ordinary broad topics
   with the same slugs, so every value a caller used to pass remains valid.
3. **`memory_remember`'s `topic` becomes a string or a list of slugs.** A single string still works and
   means a list of one. On an update that omits it, the page keeps its own topics. A page's legacy
   single `topic:` scalar is read as its first topic and rewritten as `topics:`.
4. **The mirror writes the page and nothing else.** No index line, no Unfiled index, no root
   `MEMORY.md` edit, no hub edit — for remember and for forget alike. The hubs in `TOPICS/` and the root list of broad hubs are generated
   from `topics:` by the vault pipeline (context#331 decisions 2 to 7, owned by the vault tickets).
   `upsertIndexLine`, `removeIndexLine`, `ensureRootLink`, the `(02.MEMORY/<file>)` markers, the
   Unfiled indexes and `CONTEXT_THEME_TOPICS` are deleted once the legacy layout is (decision 7).
5. **No inbox staging.** A new memory is written to where it will live, in the same commit that
   publishes it ([ADR-007](adr-007-publish-then-reveal-mirror-writes.md) is unchanged: scratch
   worktree, push, then reveal). The filing agent's staging role for `memory_remember` ends.
6. **A writer with no topic input gets `unsorted`.** The vault lint requires one topic per memory.
   The store has no topics column, so a row the reconciler materialises from a Worker write has
   none; a `memory_remember` may omit the argument. Both are filed under `unsorted`, which the
   nightly run treats like any unknown slug: it creates a stub hub and lists it in the briefing for
   Keep/Edit/Delete. This is a safety net, not a destination; callers are told to pass a topic.
7. **A switch, because the move cannot land everywhere at once.** `CONTEXT_MEMORY_LAYOUT` is
   `legacy` (default; unset counts) or `flat`, read by every writer on every call. It exists so code can ship
   and be deployed before the vault moves, and is removed with the legacy code after the cutover.
   - *Readers* look in both `MEMORY/` and `02.MEMORY/` whatever the switch says (scope signal, file
     import, files→store reindex, reachability audit, page lookup by `name`), so a vault half-way
     through the move stays readable.
   - *Writers* refuse to write a layout the vault is not in: `flat` against a vault that has
     `02.MEMORY/` and no `MEMORY/`, or `legacy` against one that has `MEMORY/` and no `02.MEMORY/`.
     The refusal names the variable, writes nothing, and leaves the store row in place. Layout
     detection elsewhere (the filing agent, the lints) is "`MEMORY/` exists", so a stray write
     creating the directory early would flip them all before the move; the refusal is what stops it.
     A vault with neither directory may take either.
   - A page that already lives in the other directory is updated in place, not duplicated.
   - **Done (argus#835):** after the cutover the switch, the layout guard, the `02.MEMORY/` reads and
     the legacy index code were deleted. The mirror writes `MEMORY/` only.
8. **Unchanged:** the store, `content_hash` and tombstone-gated deletion ([ADR-006](adr-006-tombstone-gated-reconciler-deletion.md)), the
   store→files reconciler's design ([ADR-005](adr-005-reconciler-mirrors-non-stdio-writes.md)),
   `applies_to`, and the kb git lock.

## Consequences

- The reachability lint has to accept a memory as reachable through its `topics:` rather than a link,
  because a remember or forget no longer edits any hub: a hub's generated link region may be stale
  between pipeline runs. context's `reachability_lint.py` exempts links inside a hub's generated
  region and counts a memory with at least one topic as reachable. `vault_lint.py` keeps the strict
  rules, report-only.
- Worker-written memories (claude.ai, vault-agent) reach the vault through the reconciler with no
  topic, so they are all `unsorted` until the pipeline or a later `memory_remember` retopics them.
  A topics column in the store would close that; it is not part of this decision.
- A memory moved between topics changes one file. There is no second file to keep in step, and the
  commit shows the change.
- Until the legacy code is removed there are two layouts in the source. Every legacy-only path is
  marked, and the removal is one deletion PR.
- ADR-003 and ADR-008 are superseded and left as written. The legacy sections of
  `CONVENTIONS.md` stay, labelled, until that deletion PR.
