#!/usr/bin/env bats
# memory-consolidation-digest.sh — phase 1 prompt. It tells the model that the
# memories live in MEMORY/.

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  VAULT_DIR="$HOME/vault"
  mkdir -p "$VAULT_DIR"
  export CONSOLIDATION_VAULT="$VAULT_DIR"
 # A private prompt path: the default is a fixed /tmp file shared by every run.
  export CONSOLIDATION_DIGEST_PROMPT_FILE="$HOME/digest-prompt.md"
  mkdir -p "$HOME/.argus"
}

teardown() { teardown_fake_home; }

render() { bash "$REPO_ROOT/hooks/memory-consolidation-digest.sh"; }

@test "points the model at MEMORY/ and never mentions 02.MEMORY" {
  mkdir -p "$VAULT_DIR/MEMORY"
  run render
  [ "$status" -eq 0 ]
  grep -qF "ls $VAULT_DIR/MEMORY/*.md" "$output"
  grep -qF "every *.md file in $VAULT_DIR/MEMORY/" "$output"
  grep -qF "$VAULT_DIR/MEMORY.md" "$output"
  if grep -qF "02.MEMORY" "$output"; then echo "case: flat vault mentions 02.MEMORY" >&2; return 1; fi
}
