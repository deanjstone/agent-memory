# Memory Conventions

Canonical spec for what gets saved as a persistent memory, how each type is structured, and how memories should be recalled and applied. This is the source of truth for memory-writing behavior across every Claude Code session — previously this lived only as inline guidance in `~/.claude/CLAUDE.md` (`argus-config`); this doc replaces that copy. See ADR-0043 / mcp-memory#43 for why the split happened.

Claude Code's harness also shows a generic version of this taxonomy automatically whenever `autoMemoryDirectory` is configured in `settings.json` — that built-in text is a fixed product template, not something this project can edit. This document is the project-specific version: it should be treated as authoritative wherever the two differ, and is the one CLAUDE.md and future automation should point at.

**Frontmatter is flat — `type` sits at the top level, not inside a `metadata:` block.** This is one of the places the two differ, and it differs permanently: the harness's built-in template still shows the nested `metadata:` form and cannot be edited. Follow this document. Real OKF requires only a top-level `type` anyway (`MEMORY/reference_example.md`), so the nesting was a local embellishment; it was removed in context#161. The import parser accepts both shapes while the vault's existing files migrate (context#163), preferring the top-level `type`.

## Storage model

- Canonical store: Supabase `memories` table (see `ARCHITECTURE.md`).
- Disk mirror: `~/cairn` (the cairn vault). The MCP write path (`memory_remember`/`memory_forget` on the stdio transport) writes both Supabase and the disk mirror — see [ADR-002](decisions/adr-002-mcp-dual-write-path.md) and [ADR-003](decisions/adr-003-mirror-theme-index-write-target.md).
- **Layout ([ADR-009](decisions/adr-009-flat-memory-topics-frontmatter.md)).** Memory pages live flat in `~/cairn/MEMORY/` (`MEMORY/<type>_<slug>.md`) and carry their own membership in a `topics:` frontmatter list. The mirror writes the page and nothing else: no index line, no root or hub edit, no staging folder. The topic hubs in `~/cairn/TOPICS/` and the root `MEMORY.md` (a small list of the broad hubs) are generated from `topics:` by the vault pipeline.
- **Vault folders and the lint (context#313).** The folder is the page's `type:`: `MEMORY/` (memories, 5 KB cap), `TOPICS/` (hubs, 3 KB), `SESSIONS/` (8 KB), `ISSUES/` (12 KB), `SOURCES/`, `ARCHIVE/` (superseded pages, each with `superseded_by:`), `INBOX/` (transient). The vault's `scripts/vault_lint.py` enforces it and **blocks**: a memory over 5 KB fails the `vault-lint` check. Keep a memory under 5 KB; when a page is bigger, put the long detail in `SOURCES/` or archive the full page as `ARCHIVE/memory/<file>` behind a summary that ends with `Full page: ` and that path. The vault's `CLAUDE.md` "Layout and the lint" section is the source for the rules and their fixes.

## Types of memory

There are eight kinds of memory (the v2 vocabulary — context#204 decided it, context#213 rolled it out). Every saved memory must fit exactly one. The v1 values `user`, `feedback` and `project` are retired: `memory_remember`, the import and the reindex all reject them, and the store migrations (Supabase `010`, D1 `0004`) remove them from the stores. `reference` carried over unchanged.

Each type has a one-line classifier rule.

### `fact`

A durable truth about the user, a system, a tool or the environment — including tool/system gotchas and project state.

### `preference`

The user wanted, directed or confirmed an approach — the subject of the `**Why:**` line is the user.

### `pattern`

A corrective rule from a mistake the agent made or nearly made — the subject is the agent.

### `decision`

A choice between alternatives, with its rationale.

### `tension`

An unresolved trade-off that the page itself says is still open.

### `question`

An open question awaiting an answer.

### `methodology`

A repeatable multi-step procedure that isn't a skill file.

### `reference`

A pointer to an external system or resource, so a future session knows where to look rather than needing the answer restated inline.

**Body structure** for `preference`, `pattern` and `decision`: the rule, preference or choice first, then a `**Why:**` line (the reason — often a past incident or a stated preference) and a `**How to apply:**` line (when/where it kicks in). The "why" is what lets a future session judge edge cases instead of blindly pattern-matching the rule. For `fact` pages that describe state which decays (who is doing what, by when), convert relative dates to absolute ones at save time.

## What NOT to save

Even when a save would technically fit one of the eight types above, skip it if it falls into any of these — they're all things a fresh read of the current state already answers correctly, so a stored memory would only go stale:

- Code patterns, conventions, architecture, file paths, or project structure — derive these by reading the current project state.
- Git history, recent changes, or who-changed-what — `git log`/`git blame` are authoritative.
- Debugging solutions or fix recipes — the fix lives in the code; the commit message carries the context.
- Anything already documented in a `CLAUDE.md` file.
- Ephemeral task details — in-progress work, temporary state, current-conversation-only context.

These exclusions apply even when explicitly asked to save something covered above. If asked to save a PR list or an activity summary, first ask what was *surprising* or *non-obvious* about it — that's the part worth keeping; the rest is derivable.

## How to save a memory

Two steps, always in this order:

1. **Write the memory to its own file** (e.g. `pattern_testing.md`) with this frontmatter:

   ```markdown
   ---
   name: short-kebab-case-slug
   description: one-line summary — used to judge relevance in future sessions, so be specific
   type: fact | preference | pattern | decision | tension | question | methodology | reference
   applies_to:
     - argus
     - wsl2
   status: stable
   stale_after: "2026-12-31"
   ---

   {{memory content — for preference/pattern/decision, use the rule + **Why:** + **How to apply:** structure above}}
   ```

   Frontmatter is **flat** — every field sits at the top level, never nested under a
   `metadata:` block (context#161). `applies_to` is the list-valued field, written as a
   YAML block sequence. The optional lifecycle fields are `status`, `stale_after`,
   `superseded_by` and `superseded_at`.

   The mirror writes keys in one canonical order — `name`, `description`, `type`, `topics`,
   `applies_to`, lifecycle fields, then any keys it does not manage in the order the file
   already had them — through a single serializer shared by `memory_remember` and the
   reconciler (argus#465). Re-mirroring an unchanged memory is therefore byte-identical, and a
   file that differs only in key order is left as it is rather than rewritten.

   `description` is free text, so the serializer writes it as a YAML double-quoted scalar when the plain form
   would be invalid strict YAML — it holds `: ` or ` #`, opens with an indicator such as `*`, `&`, `!` or a
   quote, or would read as a boolean, null or number (argus#819). A valid plain description stays plain, and a
   file whose description is already quoted keeps its spelling byte for byte. Readers get the quotes back from
   `scalar()` and strip them with `unquoteYamlScalar`. `name`, `type`, `topic`, `topics` and `applies_to` are
   slug- or enum-validated, so only `description` can carry those characters.

   `applies_to` (optional, argus#268) names the scopes a memory is relevant to, so a future
   session can be shown the memories that apply to the repo or machine it just opened. Each
   entry is either a **broad domain** — `all-repos`, `wsl2`, `windows`, `homelab` — or a
   **repo name** (`argus`, `budget`). `memory_remember` validates it and rejects anything
   that is neither: a value must be on the domain allowlist or be shaped like a repo name
   (lowercase, alphanumeric with `.`, `_` and `-` between, starting and ending
   alphanumeric, max 64 chars; max 10 scopes). Validation is a **shape** check, not an
   existence check — the write path runs in a CF Worker with no repo list to consult, and a
   validator that needed one would fail closed wherever it could not reach it. It therefore
   catches prose (`the WSL2 box`, `all repos`) but accepts a near-miss of a domain (`wsl`)
   as a repo name.

   Omit `applies_to` entirely to leave it unset; an empty list is rejected. The column is
   nullable so that "no scope stated" has exactly one representation, and `applies_to:` with
   nothing after it — the shape left behind by the era when this was written as prose — is
   not it. An upsert that omits the field keeps whatever scopes are already stored rather
   than clearing them.

   Tag `applies_to` on any memory whose pattern is likely to recur beyond where it was
   written. The write-time discipline costs nothing and the field is queryable the moment a
   reader wants it.

   Link related memories in the body with `[Title](other-name.md)`, a path relative to the memory's folder (the other file's `name:` slug). Link liberally — a link to a memory that doesn't exist yet just marks something worth writing later.

   Links use the markdown form only. A wikilink (`[[other-name]]`) is no longer accepted: the graph
   ignores it and the reconciler holds the page until it is rewritten.

2. **Add a one-line pointer to `MEMORY.md`** under the relevant section: `- [Title](file.md) — one-line hook`.

Before writing a large `MEMORY.md` or vault-file diff, re-read the file immediately beforehand — not from an earlier turn's cached content — and prefer small single-line edits over full-file rewrites. Another live session or a parallel process can write to the same file between your read and your write; if a memory file looks reverted or keeps re-diverging, suspect a concurrent writer before re-diagnosing git state.

**Updating a memory needs a `reason`.** Calling `memory_remember` on a key that already exists is an update, and it is refused unless `reason` says why the memory is changing. The reason goes into the mirror commit's body (`reason: …`), not the file. Creating a new memory needs no reason. Worker writes reach the vault through the reconciler, and the store has no reason column, so their commits say `reason: (not supplied — Worker write)`.

### Lifecycle and freshness

The store and mirror frontmatter carry four optional lifecycle fields:

- `status`: `draft`, `stable`, `deprecated`, `stale` or `superseded`. `stable` is the OKF v0.3
  default ([OKF v0.3 spec](https://raw.githubusercontent.com/open-knowledge-format/open-knowledge-format/main/SPEC.md)). `deprecated` is kept for links and history; `stale` and `superseded` are local values
  for memories that need review or have been replaced.
- `stale_after`: an RFC 3339 date or timestamp. The memory is stale on or after that instant.
- `superseded_by`: the key of the replacement memory.
- `superseded_at`: when the replacement was recorded.

No lifecycle fields means current. A `stale`, `superseded` or `deprecated` status, an elapsed
`stale_after`, or a malformed `stale_after` makes a memory out of date. `memory_list` and the
first-prompt hook omit out-of-date rows; `memory_recall` and `memory_search` still return them and
label them. The memory map keeps the node but does not connect it through topic edges.

`memory_remember` accepts `status` and `stale_after`. `replaces: ["<key>", ...]` works for every
memory type: the write records `status: superseded`, `superseded_by` and `superseded_at` on each
named predecessor in the store and mirror. `replaces: "none"` remains available for a new
preference that is separate from existing candidates. Set a field to `null` to clear it.

The memory map includes each node's lifecycle fields. Out-of-date nodes remain visible with their
status and timestamps, but their topics are cleared and they do not create topic edges or appear in
topic hubs.

Do not write duplicate memories — check for an existing file to update first. Keep `name`, `description`, `type` and `applies_to` in the frontmatter in sync with the content.

## When to recall memories

- When memories seem relevant to the task at hand, or the user references prior-conversation work.
- Always, when the user explicitly asks to check, recall, or remember something.
- If the user says to ignore or not use memory: don't apply, cite, compare against, or mention memory content for that turn.

`MEMORY.md` is a pointer index, not the memory itself — the actual constraint (the `**Why:**`/`**How to apply:**` detail that should change behavior) only loads once the linked file is read. Judging a line "probably not relevant" from the one-liner alone is how memories get silently ignored; when any index entry is even tangentially related to the current task, read the full file before proceeding.

Memory records reflect what was true when written. Before answering, comparing against, or building on a memory, verify it's still correct against the current state of the referenced files/resources — if a memory conflicts with what you observe now, trust the current observation and update or remove the stale memory rather than acting on the old one.

## Before recommending from memory

A memory that names a specific function, file, or flag is a claim that it existed *at write time*. It may have been renamed, removed, or never merged since. Before recommending it:

- If it names a file path, confirm the file exists.
- If it names a function or flag, grep for it.
- If the user is about to act on the recommendation (not just asking about history), verify first — "the memory says X exists" is not the same claim as "X exists now."

A memory that summarizes repo state (an activity log, an architecture snapshot) is frozen in time. If the question is about *recent* or *current* state, prefer `git log` or reading the code over recalling the snapshot.

## Relationship to other persistence mechanisms

Memory is one of several ways state persists across a session. The distinction that matters: memory is recalled in *future* sessions; the others below are scoped to the current one.

- **Plans** — use a Plan, not a memory, to reach alignment on an approach for a non-trivial implementation task, or to persist a change of approach mid-task.
- **Tasks** — use a task list, not a memory, to break current-session work into steps or track in-progress status.

## cairn-specific rules

These apply to the disk mirror at `~/cairn` specifically, on top of the general rules above:

- cairn stays a git repo (history/revert value stands on its own). The MCP write path **commits straight to `main`, no branch + PR** — ADR-002's explicit carve-out from the standing branch+PR rule, and it is in effect now (all three gates closed: mcp-memory#35, #47, argus-config#106). The carve-out covers exactly one class of write: writes made *through* `memory_remember`/`memory_forget`. [ADR-004](decisions/adr-004-session-log-carve-out.md)'s second class, hand-written session logs, is retired (context#332): the session synthesiser is the only writer of `SESSIONS/`, and it works through the vault's nightly pipeline, not this carve-out.

  **Every other cairn edit — vault docs, unrelated files, or hand-editing a memory file — still needs branch + PR.** Anything wanting into this list needs its own ADR, not a quiet widening.
- When the user says "memorise" something, call `memory_remember` — **never write the file yourself.** The stdio server dual-writes in one step: the row to Supabase, and the mirror file under `~/cairn/MEMORY/`, then `git commit` + `push`. Things to know about it:
  - **Pass `type`.** Omitting it stores the memory in Supabase only — no mirror file, no `mirror_status` in the result.
  - **Keep the body under 5 KB; the server enforces it** (context#360). The vault lint blocks a memory over the cap, so the write that lands it on `main` used to make the next vault PR fail. Now a mirror page whose file would exceed 5120 bytes (frontmatter included) is written as a summary — whole paragraphs from the top of the body, ending in ``Full page: `ARCHIVE/memory/<file>` `` — and the full body is archived as `ARCHIVE/memory/<same file name>` with `name: <stem>_full` and `superseded_by: <stem>`, the shape context#358 gave the 12 pages that were already over. Both files go in the one commit. It truncates rather than refuses because a refused write can lose the memory, while the cut keeps every byte. The **store row keeps the full body**, so `memory_recall` is unchanged; `mirror_status` is unchanged (`written` still means on disk and pushed); the result text gains one sentence naming the archive path, and the `MirrorResult` carries `archived`. An update that fits again restores the full body and removes the archive; `memory_forget` removes it too. The store→files reconciler shapes oversize rows the same way, and the divergence/deletion hash guards (ADR-006) hash the archived full body for a page that ends in its pointer. A summary already on disk for the same full body (a curated #358 one) is kept, not re-cut.
  - Root `MEMORY.md` gets no leaf links from this path (ADR-003); it is not edited at all.
  - **Keep the vault on `main`.** `mirror_status` distinguishes four outcomes: `written` (on disk, committed, pushed to `main`), `published-not-revealed` (pushed to `origin/main` from a scratch worktree, but this machine's live checkout could not fast-forward — it is diverged, on another branch, or blocked by a differing local file; the result says why), `written-not-pushed` (committed but not pushed — the result says where), and `failed`. Only `failed` means hand-write the file. `published-not-revealed` means the memory is safe on origin: fix the live checkout (kb-sync heals a fork of redundant commits on its own), never re-write the memory. `written-not-pushed` means merge or cherry-pick that commit. Do any memory writes *before* putting the vault on a branch for a vault-doc PR.

  Hand-editing a mirror file updates disk but never Supabase, which is the authoritative read path — that leaves a ghost entry that `memory_recall` can't see. The `SessionStart` `sync-files-to-supabase.mjs` job is a backstop for files that arrive some other way, not the write path.
- CORTEX (`deanjstone/neocortex`) is out of scope for all of the above — it has its own, separate conventions and is not folded into this spec.

### Provenance (`source:` tag)

Every memory carries a `source:` tag naming the surface that wrote it. It is a **tag, not a
schema field** — `memory_list --tag` already filters on it, so no migration was needed to
introduce it.

**The server sets it, never the caller** (argus#377).
`memory_remember` stamps the tag itself from the transport it runs on, so provenance cannot
be forged and does not depend on a writer remembering to set it. A caller-supplied
`source:*` tag is **rejected** ("source: tags are set by the server…"), and so is any other
`:` — the tag schema stays `/^[a-z0-9_-]+$/`. Updates are full overwrites of the tags, so when
re-sending tags from a `memory_recall`, **drop every `source:*` tag** or the call fails;
the server keeps the row's original source on update. Also: `description` is capped at 150
characters (`MIRROR_DESCRIPTION_MAX_CHARS`) and longer values are rejected, not truncated.

- `source:claude-code` — written through the **stdio** transport (`src/index.ts`): a
  deliberate write, made because the user said "memorise". Stamped by `memory_remember`.
- `source:remote-mcp` — written through the **Worker's `/mcp`** tool surface
  (`src/worker.ts`). Names the surface, not a client: `/mcp` is stateless and shares one
  bearer token, so it cannot tell claude.ai from any other caller holding that token.
  Stamped by `memory_remember`.
- `source:vault-agent` — written by `apps/vault-agent`, the Obsidian plugin: facts its
  conversation extraction recorded without an explicit instruction, plus statements sent to
  its own MCP host's `save_to_memory`. Filtering on it shows (or unwinds) what was recorded
  unattended. Wired in argus#705 per the
  argus#309 decision. The plugin writes
  through the Worker's `/api` data plane, which stores tags as sent, so the plugin stamps the
  tag itself (`apps/vault-agent/src/core/memory/VaultAgentMemory.ts`) the way the stdio
  client stamps `source:claude-code` on its `/api` path, and keeps a row's original source on
  update. That is a client-side stamp, not a server-side one: `/api` trusts whoever holds the
  Worker token, and the plugin holds the same token stdio does.
- `source:unknown` — stamped by the store→files reconciler on any row that reached the
  store without a `source:` tag at all. Deliberately not `source:claude-code`: an
  unlabelled row's origin is genuinely unknown and guessing would corrupt the audit trail.
  Since argus#377 only writes that bypass `memory_remember` arrive unlabelled — the
  `/api` data plane (whose stdio caller has already stamped the tags), `memory_index_sessions`,
  `memory_import_context` and rows written before the fix.

**An update keeps the original source** — including `source:unknown`, which records that the
creator was never known; restamping it with whoever edits it later would be the guess that
tag exists to refuse. Only a row with no `source:` tag at all takes the updating transport's.
Rows labelled `source:unknown` before argus#377 stay that way: most were stdio writes, but
the store cannot prove which, so they are not backfilled.

### Promotion hint (`promotion-pending` tag)

A memory alone never reaches a session's loaded instructions, so a standing owner rule kept only
as a `preference` goes unread (memory-mcp#1).
When `memory_remember` stores a `preference` that has `applies_to`
(memory-mcp#7):

- The reply carries a **"Promote to instructions" hint** (also `promotion_hint` in
  `structuredContent`): file an issue in `deanjstone/argus-config` to add the rule to the global
  `CLAUDE.md`, or the orchestrator charter if only the orchestrator needs it. The writing session
  files that issue; the server cannot.
- The row is tagged **`promotion-pending`**, so an ignored hint stays findable
  (`memory_list` with `tag: "promotion-pending"`; the consolidation listing is
  context#450). Like `source:*`, the server
  sets it; the tag schema is unchanged (`/^[a-z0-9_-]+$/`, hence the hyphen). The tag is store-side:
  tags are not written to the mirror page's frontmatter.
- Nothing is added for a preference without `applies_to`, or for any other type.

The tag goes on when the row **first becomes a scoped preference**: a create, or an update that
gives an existing row the `preference` type or the `applies_to` it lacked. It is never re-added
after that, which is what lets it be cleared. An update that re-sends the tag in `tags` keeps it
(once) and gets the hint again.

**Clearing the tag.** Once the instruction change has landed, update the memory through
`memory_remember` with a `reason` (for example `promoted to CLAUDE.md in argus-config#N`) and
`tags` that omit `promotion-pending`. Updates overwrite the tags, so dropping it is the clear.
Preferences written before this change carry no tag and are not backfilled.

### Replacing a preference (`replaces` param)

Two preferences that contradict each other must not both stand
(memory-mcp#1). So `memory_remember` refuses a
**new** `preference` when same-topic preferences already exist, until the writer says what it
replaces (memory-mcp#8). The check is on both
transports, in the shared tool code, before anything is written.

**What counts as new:** a create, or an existing key re-typed to `preference`. An update to a row that
is already a preference, a write of any other type, and a write with no `type` never reach the check.

**Candidates.** A stored `preference` (never the key being written) is a candidate when:

1. it shares a topic slug with the write's `topic` (`unsorted` does not count: it means unfiled, not
   the same subject), or
2. a semantic search on the new description and body (first 500 characters, top 20 hits) returns it
   with similarity ≥ **0.80**, or ≥ **0.65** when the two also share an `applies_to` scope.

A shared `applies_to` scope alone is not enough, since `all-repos` sits on most preferences. The
thresholds are `PREFERENCE_SEMANTIC_MATCH` and `PREFERENCE_SEMANTIC_MATCH_SHARED_SCOPE` in
`src/constants.ts`. A search that falls back to full text has no similarity and adds nothing, and a
search that errors is logged and skipped, so topic overlap alone decides and a write is never blocked
by the embedding service.

**The three outcomes.**

- Candidates and no `replaces` → refused, nothing written. The error lists each candidate's key and
  description (the body's first line) and why it matched.
- `replaces: "none"` → written. Use it when the new preference is genuinely separate.
- `replaces: ["preference_a", ...]` (up to 10) → for a new preference, each name must be an existing
  `preference` other than the key itself; otherwise the write is refused naming the bad ones. The
  write marks each predecessor superseded in the store and mirror. For other types, any existing
  memory may be named.

No candidates: no friction, and `replaces` is optional. A supplied replacement list is validated for
every memory type and every write.

### Source and related links (`## Links`)

Every new or updated memory written through `memory_remember` carries a managed trailing
`## Links` section (memory-mcp#119):

```markdown
## Links

- Related: [Title A](fact_a.md), [Title B](pattern_b.md)
- Session: [2026-12-08-session](../SESSIONS/2026-12-08-session.md)
- Issue/PR: [deanjstone/agent-memory#119](../ISSUES/memory-mcp-119.md)
```

- **Related memories (`related` param + search index).** Callers may pass `related: ["<key or name>", ...]` (up to 10). The server merges those with up to 5 suggestions from the search index (excluding self, out-of-date memories, session-index rows, and low-similarity vector hits below 0.55) and writes **only links that resolve** — when writing a typed (mirrored) memory, only typed targets with a `MEMORY/` page are linked. On stdio a target is also linked only when its page is in the vault, and a target sharing the written page's file name is never linked (memory-mcp#183). Any explicit `related` target that does not resolve is dropped and reported in the reply. When none resolve, the line reads `- Related: none`.
- **Source session (`session_id` param, stdio env, or remote HTTP header).** On stdio, the server reads `CLAUDE_CODE_SESSION_ID`. On remote `/mcp` (CF Workers), callers pass the session id via the `X-Session-Id` or `Mcp-Session-Id` HTTP request header, or via the `session_id` tool argument (explicit `session_id` takes precedence on either transport). On stdio, the server resolves the id against tracked `SESSIONS/` pages (by filename stem or frontmatter `session_id:`/`originSessionId:`/`name:`) and links `[<stem>](../SESSIONS/<file>.md)` when an unambiguous page exists; otherwise it records `` `<session_id>` (unmirrored) ``. When no session id is available (and an update has none already recorded), it records `- Session: unknown` — never guessing.
- **Source issue or PR (`source_issue` param).** Accepts a GitHub issue/PR URL (`https://github.com/owner/repo/issues/123` or `.../pull/42`) or shorthand (`owner/repo#123`). Because the vault mirrors closed issues and PRs only, an open or unmirrored item stays as `[owner/repo#N](https://github.com/...)` until a matching page appears in `ISSUES/`, at which point the store→files reconciler (or the next `memory_remember` update) swaps the URL for `[owner/repo#N](../ISSUES/<file>.md)` in both the store and the mirror. When no issue or PR is known, it records `- Issue/PR: unknown`.
- **Idempotent updates.** Calling `memory_remember` with a recalled body strips and re-composes the trailing `## Links` section rather than duplicating it, preserving previously recorded sources when the update omits them. Session precedence on update is: an explicit `session_id`, then the session already recorded on the row, then the writing server's session. An update from another session keeps the original session (memory-mcp#154). A partial managed block (for example, no `- Session:` line) reads the missing line as `unknown` and keeps the lines it has.
- **Exact links (`related_exact`, memory-mcp#154).** With `related_exact: true`, `related` is the whole link set: no search-index suggestions are merged in.
- **Links-only write (`links_only`, memory-mcp#154).** With `links_only: true` and an existing key, `memory_remember` rewrites only the `## Links` section. The body, type, tags, topic and scopes are read from the stored row, and `content` is omitted. `related` is written exactly as given, so omitting it records `- Related: none`. Session and source are kept unless `session_id` or `source_issue` is passed. It still needs `reason`, and it refuses a missing key or any field that would be ignored (`content`, `type`, `topic`, `applies_to`, `description`, `status`, `stale_after`, `replaces`).
- **5 KB page cap.** Links never push an otherwise-fitting memory over `CAIRN_MEMORY_MAX_BYTES` (5120 B). Both `memory_remember` and `stageMirrorWrite` trim optional `- Related:` links from the end first (dropping search suggestions before explicit `related`), then omit `- Related: none` if needed, keeping `- Session:` and `- Issue/PR:` intact without forcing archival. Memories whose body alone exceeds 5 KB still archive the full page under `ARCHIVE/memory/` as usual.

### The store→files reconciler

The mirror described above is written **synchronously** only on the stdio transport.
Clients with no filesystem — the CF Worker, and through it `apps/vault-agent` — write the
authoritative row and nothing else. A **store→files reconciler** (`pnpm run reconcile`)
supplies the missing half after the fact: it reads rows written since a durable marker and
materialises their mirror files and a commit, reusing the same slug mapping,
index targets, lockfile and branch guard as the synchronous path.

The consequence to hold onto: **for non-stdio writes the mirror is eventually consistent,
not synchronous.** Between a Worker write and the next reconciler run, the store and disk
disagree. A file-based read during that window is stale, not wrong. The window is bounded
by the reconciler's timer interval (~15-30 minutes) and closed at every session start.

Two properties worth knowing when reasoning about it:

- **One commit per run**, batching whatever accumulated — automatic extraction can produce
  many rows in a short window, and a commit per memory would be commit spam against
  cairn.
- **A deletion needs a tombstone. A row's absence never authorises one.** `memory_forget`
  soft-deletes, setting `deleted_at` and leaving the row, and that tombstone is the only
  signal that lets the reconciler remove a file. A row merely missing from a listing is
  indistinguishable from a store defect, and acting on it would cascade a lost table into
  vault-wide file loss. This is the precedence context#160 asked for: disk is
  authoritative, files→store may delete rows, store→files may create files but never
  deletes one to match the store.
- **A memory's file is found by its frontmatter `name`, not by a computed path.** The store
  records no path, and a filing agent may move a page anywhere, so location is not
  derivable from a key. `name` is written as
  `<type>_<slug>` and survives the file being moved. The lookup uses `git grep`, which is
  gitignore-respecting by construction — the 101 Syncthing backups under `.stversions/`
  carry memory types and would otherwise match. Both executors share this lookup, so a
  `memory_forget` produces the same disk state whichever client issued it.
  A page migrated before that naming carries the store key as its `name` instead, so the
  lookup tries the store key second — the same two names the write path tries (argus#380).
  A page sitting at the derived path under any *other* name is a different key that slugs
  the same way, and the delete is refused (`name-mismatch`) rather than taking it (argus#376).
- **Zero matches means the tombstone is satisfied; more than one is refused.** Zero is the
  ordinary case rather than an edge case: a stdio forget deletes the file synchronously, so
  the reconciler meets that row with no file every time. Two pages claiming one name is
  ambiguous, and deleting either could destroy the wrong one.
- **A delete happens only if the file still hashes to what the store recorded.** The row
  carries a `content_hash` over the body **below the frontmatter**. Frontmatter is excluded
  deliberately: context#149 found a writer, still unlocated, retro-stamping frontmatter
  across the vault, and a whole-file hash would turn those pages into permanent refusals
  indistinguishable from a real human edit. A row with no recorded hash is a refusal, not a
  match, so a memory predating the column cannot be deleted unattended until it is next
  written through a sanctioned path.
- **An untyped tombstone matches by `name == key` alone** (argus#762, ADR-006 amendment). The
  row has no type to derive a name from, so the page is the one whose `name` is the key, with
  no fallback. The page's own `type` must be a memory type (`not-a-memory` otherwise), any live
  row claiming that name stops the delete and is settled, not refused: the page is that memory's (argus#879; only a listing too short to rule a claimant out still refuses as `name-claimed`). The hash gate expects
  `content_hash ?? hashMemoryBody(content)` — the hash of the body the store still holds, not a
  guess. Every other guard applies unchanged.
- **Every sanctioned writer maintains the hash.** Both data layers stamp it on upsert. Any
  future writer that edits a memory's body — context#174's filing agent above all — must
  carry it forward, or every filed memory becomes a permanent refusal whose symptom is
  deletions quietly not happening.
- **A refused delete is recorded, re-judged each run and not escalated.** The row stays tombstoned,
  the file stays on disk, and the refusal is written into the durable marker. Each run re-runs
  the guards on every carried refusal's tombstone, so one settles once its page is gone, and a
  carried key with no tombstone left in the store is dropped (argus#879). Refusing to
  choose between an explicit forget and an unexplained edit is the only honest answer, and
  it is deduped on key so it is reported once rather than once per run.
- **The durable marker is a tracked file in the vault**, committed by the run that writes
  it. It carries the reconciler's position, the keys it has reconciled and any unresolved
  refusals. The files→store reindex may absence-delete a row only if the marker shows that
  row was already reconciled — without that handshake, a Worker write awaiting its first
  run is a row whose file is legitimately absent, and the reindex would delete it. A quiet
  run neither commits nor rewrites the marker, so it leaves the working tree clean. A run
  that writes and deletes nothing counts as quiet even when its cursor would move — the
  usual case after a stdio `memory_remember`, which commits its own page. That position is
  carried by the next commit that writes, or committed alone once the cursor is a day
  behind; a new or settled refusal is committed at once. A commit that changes only the
  marker carries `[skip ci]` (argus#772). The
  run time lives in a per-machine heartbeat outside the vault
  (`~/.argus/memory-reconcile-heartbeat.json`): it changes every run, and kept in the
  tracked marker it left the vault dirty after every quiet run, which blocked kb-sync
  (argus#429).
- **It refuses to run on a vault that is not safely on a branch** — a detached HEAD, or a
  rebase, merge, cherry-pick or revert in progress — and writes nothing. Every commit path
  applies the same check, and a failed `git pull --rebase` is aborted rather than left
  half-done (argus#429, where a stopped rebase took 488 writes onto a detached HEAD).
- **It will not overwrite a mirror file carrying an uncommitted local edit.** The mirror
  write path always commits what it writes, so anything dirty in the vault's working tree
  was put there by something else — a hand edit, or a Syncthing replica landing a change
  from another machine. Such a write is declined, not applied, and reported in the run's
  warning. The asymmetry is deliberate: the store's copy is authoritative and durable, so
  declining loses nothing there, while an uncommitted edit exists in exactly one place.
  Resolve it by hand — committing the edit lets the files→store sync carry it the other way.
- **A refused write is recorded and retried every run until it resolves**
  (argus#484). The cursor moves on
  regardless, so a refusal recorded nowhere else was a row never examined again — the vault
  kept a stale mirror with no end date. Both kinds (`uncommitted`, and `diverged`: a committed
  body that matches no version the store recorded) are written into the marker's `conflicts`
  with which side differs and how to settle it, repeated in each run's warning, and listed
  in the heartbeat's `refusals` for a SessionStart signal to read. A persisting refusal keeps
  its first-seen time, so a quiet run stays quiet. Settle one with `memory_remember`: the
  file's body to keep the file, the store's content (`memory_recall`) to keep the store.
  Either rewrites both sides, and the next run drops the refusal. Refusals from before this
  rule were recorded nowhere, so the first run on an older marker scans every row once to
  find them again.
- **A stale mirror is not a divergence.** The store's `content_hash` is of the *current*
  body only, so on its own it cannot tell a hand edit from a mirror write that never landed
  (a failed `memory_remember` mirror, or any Worker update). The marker therefore records,
  per key, the body hash the file last carried while in step with the store
  (`mirroredBodyHashes`). A file still hashing to that is an earlier store version and is
  overwritten; anything else is refused as above.

See [ADR-005](decisions/adr-005-reconciler-mirrors-non-stdio-writes.md) for the design, and
[ADR-006](decisions/adr-006-tombstone-gated-reconciler-deletion.md) for the deletion rules
above, which amend its decisions 2 and 5.

### Topics (`topic` param)

`memory_remember` accepts an optional `topic`: a free-form slug or a list of up to five, lowercase
and hyphenated (`homelab`, `ci-runners`). A bare string is a list of one. It only has an effect
when `type` is also set, same gating as `description`. The eleven original themes
(`example-theme-one`, `example-theme-two`, `example-theme-three`, `example-theme-four`, `example-theme-five`,
`example-theme-six`, `example-theme-seven`, `example-theme-eight`, `example-theme-nine`, `example-theme-ten`,
`homelab`) are ordinary broad topics now, not a closed list. An unknown slug is fine: the vault's
nightly run gives it a stub hub.

- `topic` given → the page's `topics:` is exactly those slugs.
- `topic` omitted on an **update** → the page keeps its own `topics:` (a legacy `topic:` scalar
  is read as the first topic and rewritten as `topics:`). Omitting it never un-files a memory.
- `topic` omitted on a **new** memory, or a row the reconciler materialises from a Worker write
  (the store has no topics column) → `topics: [unsorted]`. Pass a topic; `unsorted` is a safety
  net so the lint's one-topic-per-memory rule holds, and the briefing lists it for triage.
- Nothing else is written: no index line, no root link, no hub edit. A hub's link section is
  regenerated from `topics:`, so it can be stale between pipeline runs, and the reachability
  lint accepts that.
- `memory_forget` is symmetric and just as small: it removes the page wherever it lives
  (`MEMORY/`) and leaves every hub alone.

- `memory_forget` removes the page **before** the store row (argus#376), because the file
  is the memory (context#153). Its result carries the same `mirror_status` as
  `memory_remember`. On `failed` the tool returns an error, the row is kept and nothing is
  published. It refuses when another live key derives the same file name, and when the
  page's body does not hash to the row's `content_hash` (a row with no hash skips that
  check). `published-not-revealed` means the delete is on `origin/main` and only this
  machine's checkout still shows the page.

See [ADR-009](decisions/adr-009-flat-memory-topics-frontmatter.md) for the design. The `topics`
list is not tracked in the store (it has no column), so it lives only in the page.
