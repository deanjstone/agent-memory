#!/usr/bin/env bats
# the daily sessions pass that drafted `capture_type: memory` files
# into 00.INBOX/ is retired; memories come from the CONTEXT vault's
# scripts/extract_memories.py. This sentinel fails if any removed file returns.

setup() {
  REPO_ROOT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "the retired memory-capture pass and its publishers stay gone" {
  for f in earlier-sessions.sh capture-drafts-publish.sh capture-drafts-dedupe.py secret-patterns.sh; do
    [ ! -e "$REPO_ROOT/hooks/$f" ]
  done
}
