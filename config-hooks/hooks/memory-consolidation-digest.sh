#!/bin/bash
# Invoked on demand by the /session-tasks skill (phase 1 of 2).
# Renders the digest-phase prompt to a file and prints the file's path.
# This phase only bulk-reads memory files into a flat digest — no judgment,
# no duplicate/staleness/promotion analysis. Cheap enough to run on haiku.
# Phase 2 (memory-consolidation-analyze.sh) reads this phase's digest output.

STATE_FILE="$HOME/.argus/last-consolidation-date"
TODAY=$(date +%Y-%m-%d)

# The daily run reads the consolidation worktree, not the Syncthing-shared vault working
# tree — same corpus, but the tree the engine is about to edit. Defaults to the vault so
# the hook stays runnable by hand.
VAULT="${CONSOLIDATION_VAULT:-$HOME/vault-a}"

# The flat memory layout keeps memories in MEMORY/.
MEMORY_DIR="MEMORY"

echo "$TODAY" > "$STATE_FILE"

mkdir -p /tmp/session-tasks "$(dirname "$PROMPT_FILE")"
DIGEST_FILE="/tmp/session-tasks/memory-consolidation-digest-${TODAY}.md"
PROMPT_FILE="${CONSOLIDATION_DIGEST_PROMPT_FILE:-/tmp/session-tasks/memory-consolidation-digest-prompt-${TODAY}.md}"

cat > "$PROMPT_FILE" <<DIGEST_EOF
# Memory Digest Collection — $TODAY

You have Read, Write, and Bash tools. Complete the full pass without asking for confirmation.

TODAY: $TODAY
VAULT: $VAULT
DIGEST OUTPUT: $DIGEST_FILE

## Task

Bulk-read every memory file at $VAULT/$MEMORY_DIR/ and write their contents to a
flat digest file. This phase is collection only — no judgment about
duplicates, staleness, promotions, or index drift. That happens in a separate
phase that reads your digest.

---

## Step 1 — Collect files

Run:
\`\`\`
ls $VAULT/$MEMORY_DIR/*.md
\`\`\`

Read $VAULT/MEMORY.md (the index) and every *.md file in $VAULT/$MEMORY_DIR/ **except**:
- Any files under staged/ or sessions/ subdirectories

---

## Step 2 — Write the digest

Use the Write tool to create: $DIGEST_FILE

For each file, include its full frontmatter and body verbatim — do not
summarize or truncate content, since the analysis phase needs the complete
text to judge duplicates and staleness accurately.

\`\`\`markdown
# Memory Digest — $TODAY

N files collected.

## MEMORY.md (index)

<full content>

---

## <filename.md>

<full frontmatter + body>

---

(repeat for every file)
\`\`\`

---

## Step 3 — Final output

After writing the file, print exactly one line:
Digest collected: N files. Digest at $DIGEST_FILE

Done when the digest file exists at the path above.
DIGEST_EOF

echo "$PROMPT_FILE"
