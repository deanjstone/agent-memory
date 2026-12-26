#!/usr/bin/env bats
# step 1: the shared vault tooling is offered under its kb names beside the old ones.

load test_helper

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  ARGUS="$HOME/.argus"
  mkdir -p "$ARGUS"
}

@test "every kb hook is a real file and no old vault name is left" {
  local name
  for name in sync auto-commit auto-pull staleness commit-lib absorb-lib; do
    [ -f "$REPO_ROOT/hooks/kb-$name.sh" ] && [ ! -L "$REPO_ROOT/hooks/kb-$name.sh" ]
    [ ! -e "$REPO_ROOT/hooks/vault-$name.sh" ]
  done
  [ -z "$(find "$REPO_ROOT/envs/wsl2/systemd/user" -maxdepth 1 -name 'vault-*.timer' -print -quit)" ]
}

@test "the hooks default to the kb git lock" {
  local hook
  for hook in kb-auto-commit.sh kb-auto-pull.sh kb-sync.sh; do
    grep -qF 'KB_GIT_LOCK:-$HOME/.argus/kb-git.lock' "$REPO_ROOT/hooks/$hook"
  done
}
