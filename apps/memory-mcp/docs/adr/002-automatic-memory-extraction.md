# ADR-002: Automatic Memory Extraction for Sessions Without Explicit `memory_remember` Calls

**Status:** Proposed  
**Date:** 2026-06-14  
**Deciders:** Project owner  

---

## Context

The current memory system is fully explicit: Claude must call `memory_remember` with a key, content, and tags during a session. This produces high-quality, intentional memories but has a coverage gap — sessions that stay focused on execution (no significant decisions, no corrections, no new conventions) never emit a `memory_remember` call, and any durable context from them is lost.

Examples of under-captured context:
- A debugging session that identifies a root cause but doesn't produce a clean "lesson"
- A code review session that confirms patterns without surfacing corrections
- A conversation that surfaces a preference or pain point but is too short to trigger explicit memory discipline

Separately, the mem0 assessment (2026-06-14 session `assess-mem0-for-argus`) ruled out replacing the current system with mem0 OSS because:
- Auto-extraction degrades curation quality for the primary memory path
- mem0 requires a separate LLM + embedding + vector DB stack
- Privacy: conversation text must leave the machine to an LLM unless a local model is used

However, the core capability — extracting memories from session text without manual authoring — is still worth having as a **supplementary layer** for sessions that produce nothing via the explicit path.

---

## Problem Statement

For sessions where `memory_remember` is never called, the question is: was nothing worth remembering, or did we just not stop to record it?

The goal is a lightweight extraction pass that answers this question and, where warranted, surfaces candidate memories — without replacing the manual authoring workflow for sessions that do generate explicit calls.

---

## Proposed Approach

Run an extraction prompt against the session transcript at session end, **only when no `memory_remember` call was made** during the session. The prompt asks Claude (or a local LLM) to identify:

1. Corrections or preference signals ("don't do X", "I prefer Y")
2. Project decisions or status changes
3. Newly confirmed patterns or gotchas

The output is a **candidate list**, not auto-committed memories. Candidates are:
- Surfaced to the user for approval (interactive sessions)
- Written to a `staged/` folder for async review (background sessions)
- Or auto-committed at low confidence threshold with a distinct `auto-extracted` tag for later review

---

## Design Decisions to Resolve

### 1. Trigger condition

**Option A — SessionStop hook, always**: Run extraction on every session end, gated by "did `memory_remember` fire this session?" The hook already exists (`ccgram-argus`). The session transcript is available in the hook context.

**Option B — Manual command `/extract-memories`**: User-triggered, runs the extraction pass on demand against the current session. Lower automation, higher control.

**Option C — Threshold-based**: Run only when session length (turns or tokens) exceeds a threshold suggesting substantive work occurred.

Recommendation: **Option A** with a `memory_remember`-call guard. Zero friction for the common case; no false positives on trivial sessions.

### 2. Extraction mechanism

**Option A — Claude via Anthropic API** (not MCP): A standalone script calls the Anthropic API with a structured prompt and the session transcript. Transcript content goes to Anthropic — same trust boundary as the live session itself, so no incremental privacy regression.

**Option B — Local LLM (Ollama / LM Studio)**: Fully air-gapped. Extraction quality is lower; requires a local model to be running. Ollama was uninstalled 2026-06-06 — not currently available.

**Option C — Mem0 OSS extraction only**: Use mem0 as the extraction engine against its own vector store, separately from the primary Supabase store. Adds the full mem0 stack for a supplementary role.

Recommendation: **Option A** — Anthropic API. Consistent with the trust boundary already in place; avoids adding infrastructure.

### 3. Commit strategy

**Candidate review (preferred)**: Extraction produces a structured list of proposed key/content/tags tuples. Surfaced to user via `AskUserQuestion` (interactive) or written to `~/.claude/memory/staged/auto-YYYY-MM-DD-HH.md` (background). User runs `memory_remember` to commit approved candidates.

**Auto-commit with tagging**: Extracted memories are committed immediately with an `auto-extracted` tag and a lower confidence marker in the content. User reviews and either ratifies (removes tag) or deletes them during periodic memory consolidation.

**Auto-commit silently**: No review. Highest noise risk. Not recommended.

Recommendation: **Candidate review** — consistent with the existing consolidation workflow.

### 4. Integration with existing consolidation pass

The daily consolidation pass (described in `argus/CLAUDE.md`) already reviews staged memory files. Auto-extracted candidates can land in `~/.claude/memory/staged/` and be processed in the same pass — no new review loop needed.

### 5. Transcript source

Claude Code hook context includes the session ID but not a full transcript dump. Options:
- Parse the session JSON from `~/.claude/` session store (already done by `remember-session` skill)
- Use ccgram's captured hook payloads if they include enough message context
- Call the Anthropic API to generate the extraction against an in-context summary rather than a raw transcript

---

## Alternatives Considered

### Alt 1: Do nothing — rely on explicit authoring only

- **Pros**: No new moving parts, perfect curation, zero false positives
- **Cons**: Sessions without discipline produce zero memory coverage. The goal of the system is to not lose durable context, and this misses a whole class of sessions.

### Alt 2: Replace explicit authoring with auto-extraction (mem0 model)

- **Rejected**: Degrades memory quality for the primary path. See 2026-06-14 assessment. Explicit authoring remains the primary path.

### Alt 3: `/remember-session` skill only

- **Pros**: Already exists; user-triggered extraction from session content
- **Cons**: Requires deliberate invocation; doesn't close the gap for sessions where the user doesn't think to run it

The new extraction pass is the automated equivalent of `/remember-session` scoped to sessions with no explicit calls.

---

## Privacy Considerations

- Extraction runs on session transcript text. If using the Anthropic API, this content is subject to Anthropic's data handling policies — same as every message already sent during the session.
- No new third parties are introduced.
- If privacy requirements increase (e.g. sensitive project work), a local model option must be available. Keep Option B (Ollama) as a documented fallback even though it's not currently installed.
- Never send Bitwarden secrets, API keys, or credential values to the extraction pass. The extraction prompt must explicitly exclude credential content.

---

## Consequences

### Positive
- Closes the coverage gap for execution-heavy, decision-light sessions
- Fully additive — no change to the explicit authoring workflow
- Integrates into the existing consolidation review loop without a new UX surface
- Extraction quality can be tuned independently of the primary memory tools

### Negative / Trade-offs
- Adds a SessionStop hook dependency — must handle failures gracefully (extraction error must not block session teardown)
- Candidate review requires periodic attention; if the staged folder is ignored, it grows stale
- Transcript parsing is fragile if the session store format changes
- LLM extraction will produce false positives — the review step is mandatory, not optional

---

## Future Work

- **Semantic deduplication pre-commit**: Before surfacing a candidate, embed it and check cosine similarity against existing memories. Suppress candidates that are close matches to something already stored. Requires the semantic search upgrade (ADR-001 future work).
- **Confidence scoring**: Rate extraction candidates by how clear the signal was (explicit correction vs inferred preference) and sort the review list accordingly.
- **Feedback loop**: Track which auto-extracted candidates are approved vs discarded over time; tune the extraction prompt based on the discard rate.
