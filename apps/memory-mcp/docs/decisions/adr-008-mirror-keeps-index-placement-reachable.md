---
title: ADR-008 — The mirror keeps a memory's index placement, and every index it writes reachable
status: superseded
superseded_by: adr-009
date: 2026-10-08
amends: adr-003   # decisions 2 and 3
---

# ADR-008: The mirror keeps a memory's index placement, and every index it writes reachable

## Context

Three defects in the index line `memory_remember` maintains turned the vault's reachability
lint red on `main` or quietly undid curation:

- argus#464: an update that omitted `topic`
  moved an already-filed memory's line to `_index-unfiled-<type>.md`. ADR-003 decision 2 said
  exactly that — "`topic` omitted → Unfiled" — but it was written for creates. On an update the
  caller is not asking to un-file the memory; the reconciler, which never has a topic, already
  inherited the existing placement. A later move out of that Unfiled index left it empty, which
  the lint also fails.
- argus#467: an Unfiled index the mirror
  created was not linked from root `MEMORY.md`, because ADR-003 decision 2 forbade this path from
  writing the root. Every memory in it was unreachable. (The evidence commit, context `95618afa`,
  was the #464 path creating `_index-unfiled-decision.md`.)
- argus#470: every update replaced the line's
  title with one generated from the key, and moved the line to the end of its section.

The lint (`deanjstone/context` `scripts/reachability_lint.py`) fails on a memory not reachable
from the root through a linked index (check 1) and on an index file with no links (check 3).

## Decision

1. **No `topic` means "keep it where it is".** On any write without a topic, the line stays in
   the index that already links the page; failing that, it goes to the theme the page's
   frontmatter `topic` names; only failing both does it go to the type's Unfiled index. A topic
   that is given still moves the line (ADR-003 decision 3).
2. **The mirror owns the reachability of the indexes it writes.** Writing a line into an index
   that root `MEMORY.md` does not link adds the root link — `- [<heading>](02.MEMORY/<index>.md)`,
   after the root's last entry — in the same commit. Removing the last link from an index deletes
   the file and its root link. These are the only root edits this path makes; it still never
   writes a leaf link there, so ADR-003's "title-only index of index files" holds.
3. **An existing index line belongs to the index.** It is rewritten only when the memory's
   description changed *and* the line is still in the generated form
   `- [Title](02.MEMORY/<file>.md) — hook` with a single link. Then only the hook changes; the
   title and position are kept. A line moved by a topic change keeps its title.

### Why link on creation rather than pre-provision every Unfiled index

#467 offered a second option: create and root-link `_index-unfiled-<type>.md` for all eight v2
types up front, so the write path never creates one. That conflicts with lint check 3 — four of
them (`pattern`, `tension`, `question`, `reference`) would be empty and fail it, unless they were
seeded with a placeholder link, which is a dangling or fake entry. Linking at creation and
unlinking at emptying keeps both checks true with no placeholder, and also repairs an index the
root had lost the next time a line is written into it.

## Consequences

- Root `MEMORY.md` is staged by the mirror's commits. Its link order is append-only from this
  path; a curated order is kept, a new Unfiled link lands at the end.
- A theme index that loses its last line is deleted too. It comes back, linked, with the next
  memory filed under that theme.
- The filing agent in `deanjstone/context` creates Unfiled indexes the same way the mirror used
  to, and needs the equivalent of decision 2 on its side.
