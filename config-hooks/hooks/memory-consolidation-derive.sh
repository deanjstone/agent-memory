#!/bin/bash
# Phase 2 of memory consolidation: turn the digest into structured findings JSON.
#
# Replaces memory-consolidation-analyze.sh, which wrote a prose draft to
# ~/vault-a/00.INBOX/ that only a human running the /session-tasks menu could ever
# act on. Nobody did, so drafts accumulated unread.
#
# This phase derives and nothing else. Every decision downstream — dedup against the
# branch, suppression, tier assignment, application, lapse detection, wikilink repair —
# belongs to consolidation_engine.py, which is deterministic and testable. A model that
# also applied its own judgments could not give the same bytes twice, and requires
# the daily run and the consolidation-review skill to be interchangeable.
#
# Renders the prompt to a file and prints that file's path, matching its siblings.

set -uo pipefail

TODAY=$(date +%Y-%m-%d)
VAULT="${CONSOLIDATION_VAULT:-$HOME/vault-a}"
# shellcheck source=scripts/config-root.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)/scripts/config-root.sh"
CONFIG_ROOT="${CONSOLIDATION_CONFIG_ROOT:-$(config_deploy_copy)}"

# The flat memory layout keeps memories in MEMORY/ and generates
# its topic hubs.
MEMORY_DIR="MEMORY"
REPLACE_LINE_SECTION=$(cat <<'FLAT_EOF'
### replace-line
**Not applicable in this vault.** Index lines live in the topic hubs under `TOPICS/`
and in root `MEMORY.md`, and the vault pipeline regenerates their link regions, so an
edit to a hook line would be overwritten. Do not emit `replace-line` findings and do not
look for index drift.
FLAT_EOF
)

DIGEST_FILE="/tmp/session-tasks/memory-consolidation-digest-${TODAY}.md"
FINDINGS_FILE="${CONSOLIDATION_FINDINGS_FILE:-/tmp/session-tasks/memory-consolidation-findings-${TODAY}.json}"

PROMPT_FILE="${CONSOLIDATION_PROMPT_FILE:-/tmp/session-tasks/memory-consolidation-derive-${TODAY}.md}"

mkdir -p /tmp/session-tasks "$(dirname "$PROMPT_FILE")"

cat > "$PROMPT_FILE" <<DERIVE_EOF
# Memory Consolidation — derive findings — $TODAY

You have Read, Write and Bash tools. Complete the pass without asking for confirmation.

DIGEST INPUT:   $DIGEST_FILE
VAULT:          $VAULT
MANIFEST:       $VAULT/.consolidation/manifest.json
SUPPRESSIONS:   $VAULT/.consolidation/suppressions.json
RETIRED:        $VAULT/.consolidation/retired.json
INSTRUCTIONS:   $CONFIG_ROOT/envs/wsl2/CLAUDE.md, $CONFIG_ROOT/envs/windows/global-CLAUDE.md, $CONFIG_ROOT/envs/remote-host/CLAUDE.md
RATIONALE:      $CONFIG_ROOT/docs/instructions/
OUTPUT:         $FINDINGS_FILE

Your only job is to **derive findings**. Do not edit any memory file, any index, or any
instruction file. Do not delete anything. Write exactly one file: the JSON at OUTPUT.
A deterministic engine reads that JSON and decides what actually happens.

## Step 1 — Read

1. $DIGEST_FILE — every memory file's full content, collected in phase 1. If it is
   missing or empty, write \`{"findings": []}\` to OUTPUT, say collection failed, and stop.
   Do not fabricate content.
2. The MANIFEST, if it exists — findings already proposed on the consolidation branch.
3. The SUPPRESSIONS file, if it exists — findings previously rejected.
4. The three INSTRUCTIONS files — needed so you stop proposing what is already there.

Do not re-derive a finding that is already in the manifest or the suppressions file. The
engine deduplicates too, but a run that proposes nothing new should cost nothing to review.

## Step 2 — Derive

Four categories. Emit nothing for a category with no findings.

### delete
A file whose subject is dead: a concluded or archived project, a superseded record, a
build log for a repo that no longer exists. The file usually says so about itself.

**Every delete must carry \`evidence\`** — a list of \`{"class": ..., "cite": ...}\` showing
*why the page is dead*, not just that it looks old. The engine re-verifies each cite and
downgrades a delete without sufficient evidence to \`needs-judgment\`, so a delete you
cannot evidence is a delete you should not propose. Five classes:

Checkable — the engine verifies these itself, and **one is sufficient alone**:
- \`entity-absent\` — a path, systemd unit, binary or MCP-server file the page names is gone.
  Cite one absolute or \`~\` path. The engine checks it on **its own host (remote-host)**, with
  \`~\` expanded there, so cite only a path that would exist on remote-host if the thing were
  still alive. A WSL2-only path proves nothing there; use a registry class for those.
  Relative paths are refused.
- \`target-retired\` — the page's \`applies_to\` target is in RETIRED. Cite the registry name.
- \`tool-retired\` — a tool the page describes is in RETIRED. Cite the registry \`name\` or one
  of its \`aliases\`, exactly. Read RETIRED first; a name that is not there is unverifiable.

Judgment — shape-checked only, so **two judgment classes are required** (one of each):
- \`contradicted\` — a newer page contradicts it. Cite that page (\`$MEMORY_DIR/<page>.md\`) and
  the \`memory_remember\` update reason from its git history.
- \`issue-retired\` — an issue the page depends on was closed won't-fix or superseded. Cite
  it as \`owner/repo#N\` or its URL, and say how it was closed.

**Age is supporting only.** A page's age may appear in \`reason\`, never in \`evidence\`, and
never triggers a delete on its own — an old page about a live subject is not stale.

**Mixed pages are \`critical\`, not delete.** If a page qualifies but part of it holds a
lesson that does not depend on the dead subject — a gotcha, a debugging technique, a
pattern that would bite again elsewhere — emit \`critical\` asking for that lesson to be
extracted first, even when the evidence would otherwise suffice. The engine cannot tell a
mixed page from a dead one; only you can.

**Check inbound wikilinks first.** Run:
\`\`\`
grep -rl "\\[\\[<slug>\\]\\]" $VAULT/$MEMORY_DIR/
\`\`\`
(\`<slug>\` is the filename without \`.md\`.) If anything links to it, a plain delete would
leave a dangling reference in someone else's sentence, and the engine will refuse it as a
judgment call. Either propose a **merge** into the file the content now lives in, or leave
it alone and say so in a \`critical\` note. Do not propose a delete you know will be refused.

### merge
Two files covering the same ground. Name the primary in \`into\`; the other is \`file\` and
is the one that goes away. The engine repoints every inbound wikilink to the primary.
**Merging does not copy content** — propose a merge only when the primary already says
everything worth keeping, otherwise raise it as \`critical\` for a human to write.

$REPLACE_LINE_SECTION

### promote
A pattern that recurs across **three or more** separate memory files and belongs in the
global instructions instead. Quote the recurring pattern in \`reason\`, name the files it
appears in, and put the exact prose to add in \`after\`.

\`after\` carries the **hard rule only**: what to do, its trigger, its exceptions, and the one
command or path needed to follow it. No issue refs, no dates, no incident history, no "this
was rediscovered N times" — \`tests/check_structure.py\` fails on those in an instruction
part. Put the why and the history in \`reason\`; on accept, the human files it under
RATIONALE as \`docs/instructions/<section>.md\` and links it from the rule.

Before proposing one, read the three INSTRUCTIONS files and confirm it is not already
covered. Most near-misses are: the section exists and says something adjacent. If the
existing text nearly covers it, that is not a promotion — say so and move on.

Set \`section\` to the heading it belongs under (no \`##\`). Target all three instruction
files unless the pattern is genuinely environment-specific; narrowing is the human's call
on accept, not yours.

**Read \`$CONFIG_ROOT/AGENTS.md\`'s \`## Instruction-file scope\` section before choosing
targets.** Some sections are absent from a file *on purpose* — \`Installing tools\` is WSL2-only
because its content is the WSL2 user-namespace \`sudo\` situation, \`Codex Delegation\` skips
Windows because agent-intern is not configured there. That table records which absences are deliberate and
why. A promotion that "fixes" one of them is a regression dressed as a correction, so if
your pattern belongs under a section that table marks environment-specific, target only the
files it lists.

The reverse also holds: a rule that genuinely applies everywhere goes in all three, and
\`tests/verify_hook_paths.bats\` now fails CI if a shared behavioural section drops out of
any file. Targeting one file with a universal rule is what an earlier incident was filed to
fix — the deleted \`memory-consolidation-apply.sh\` promoted only to \`wsl2/CLAUDE.md\`, so
shared rules silently stopped propagating.

### critical
Not an edit and never applied — a narrative warning for a human: a corrupted file, an
unresolved contradiction between two memories, a cluster too tangled to mechanise. Use
\`{"action": "critical", "file": ..., "reason": ...}\`. Prefer this over forcing a bad edit.

## Step 3 — Write $FINDINGS_FILE

Exactly this shape, valid JSON, nothing else in the file:

\`\`\`json
{
  "generated": "$TODAY",
  "findings": [
    {"action": "delete", "file": "$MEMORY_DIR/project_dead.md", "reason": "why",
     "evidence": [{"class": "tool-retired", "cite": "ccbot"}]},
    {"action": "delete", "file": "$MEMORY_DIR/decision_dropped.md", "reason": "why",
     "evidence": [{"class": "contradicted", "cite": "$MEMORY_DIR/decision_newer.md — update reason: replaced by X"},
                  {"class": "issue-retired", "cite": "an earlier issue closed not planned"}]},
    {"action": "merge", "file": "$MEMORY_DIR/dup.md", "into": "$MEMORY_DIR/primary.md", "reason": "why"},
    {"action": "promote", "file": "$MEMORY_DIR/feedback_one.md", "section": "Verify Before Trusting",
     "after": ["- The prose to add."], "reason": "recurs in feedback_one, feedback_two, feedback_three"},
    {"action": "critical", "file": "$MEMORY_DIR/tangled.md", "reason": "why a human is needed"}
  ]
}
\`\`\`

Rules:

- \`file\` paths are **repo-relative** (\`$MEMORY_DIR/x.md\`), never absolute, never bare filenames.
- \`before\` and \`after\` are **arrays of lines**, never one embedded string with \`\\n\`.
- **Do not supply \`before\` for \`delete\` or \`merge\`.** The engine reads the file itself —
  transcribing a whole file is error-prone and a slip is indistinguishable from a real edit.
- **Every \`delete\` carries \`evidence\`**: one checkable class, or two judgment classes.
  Without it the engine holds the delete for a human instead of proposing it.
- Never set \`state\`. Everything arrives as \`proposed\`; the human accepts.
- An empty finding list is a good outcome, not a failure. Emit \`{"findings": []}\` and say so.

## Step 4 — Final output

Print exactly one line:
Derived N finding(s): D delete, M merge, R replace-line, P promote, C critical. JSON at $FINDINGS_FILE
DERIVE_EOF

echo "$PROMPT_FILE"
