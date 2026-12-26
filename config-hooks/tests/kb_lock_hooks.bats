load test_helper.bash

# kb-auto-commit.sh and kb-auto-pull.sh take the
# machine-wide kb git lock — the same flock(2) lock kb-sync.sh, the
# remote-host runners and memory-mcp hold. These hold that lock from a separate
# flock(1) process and assert each hook is actually excluded by it, and that a
# hook which runs is holding it while it touches git.

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
  export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
  export KB_GIT_LOCK="$HOME/.argus/kb-git.lock"
  mkdir -p "$(dirname "$KB_GIT_LOCK")"

  ORIGIN="$HOME/origin.git"
  SEED="$HOME/seed"
  VAULT="$HOME/vault-a"
  git init -q --bare -b main "$ORIGIN"
  git clone -q "$ORIGIN" "$SEED" 2>/dev/null
  echo "body" >"$SEED/note.md"
  git -C "$SEED" add -A
  git -C "$SEED" commit -q -m seed
  git -C "$SEED" push -q origin main
  git clone -q "$ORIGIN" "$VAULT"
  BASE_COUNT="$(git -C "$VAULT" rev-list --count HEAD)"
  HOLDER_PID=""
}

teardown() {
  [ -n "$HOLDER_PID" ] && kill "$HOLDER_PID" 2>/dev/null
  teardown_fake_home
}

# Holds the lock from another process for $1 seconds. -o so the lock dies with
# flock itself, and every fd closed so bats does not wait on the sleep.
hold_lock() {
  flock -o "$KB_GIT_LOCK" sleep "$1" >/dev/null 2>&1 3>&- &
  HOLDER_PID=$!
  local tries=0
  while flock -n "$KB_GIT_LOCK" true; do
    tries=$((tries + 1))
    [ "$tries" -lt 100 ] || return 1
    sleep 0.05
  done
}

commits_now() { git -C "$VAULT" rev-list --count HEAD; }

# A pre-commit hook in the vault that records whether the lock was free at the
# moment git committed. A fresh open of the lockfile is a separate holder, so it
# cannot take a lock the hook script is holding — even though it is a descendant.
probe_lock_at_commit() {
  cat >"$VAULT/.git/hooks/pre-commit" <<EOF
#!/usr/bin/env bash
if flock -n "$KB_GIT_LOCK" true; then echo free; else echo held; fi >"$HOME/lock-at-commit"
EOF
  chmod +x "$VAULT/.git/hooks/pre-commit"
}

@test "kb-auto-commit: skips loudly and leaves drift dirty while another writer holds the lock" {
  echo "edited" >>"$VAULT/note.md"
  hold_lock 30
  export KB_AUTO_COMMIT_LOCK_WAIT=1

  start=$SECONDS
  run bash "$REPO_ROOT/hooks/kb-auto-commit.sh"

  [ "$status" -eq 1 ]
  [[ "$output" == *"COMMIT SKIPPED"*"$KB_GIT_LOCK"* ]]
  [ $((SECONDS - start)) -ge 1 ]
  [ "$(commits_now)" -eq "$BASE_COUNT" ]
  [ -n "$(git -C "$VAULT" status --porcelain)" ]
}

@test "kb-auto-commit: waits for a short-lived holder, then commits while holding the lock and releases it on exit" {
  echo "edited" >>"$VAULT/note.md"
  probe_lock_at_commit
  hold_lock 1
  export KB_AUTO_COMMIT_LOCK_WAIT=5

  run bash "$REPO_ROOT/hooks/kb-auto-commit.sh"

  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((BASE_COUNT + 1))" ]
  [ "$(cat "$HOME/lock-at-commit")" = "held" ] || { echo "case: lock held while git commits" >&2; return 1; }
 # Released on exit.
  flock -n "$KB_GIT_LOCK" true || { echo "case: lock released on exit" >&2; return 1; }
}

advance_origin() {
  echo "upstream" >>"$SEED/note.md"
  git -C "$SEED" commit -q -am upstream
  git -C "$SEED" push -q origin main
}

@test "kb-auto-pull: does not fast-forward while another writer holds the lock" {
  advance_origin
  hold_lock 30
  export KB_AUTO_PULL_LOCK_WAIT=1

  run bash "$REPO_ROOT/hooks/kb-auto-pull.sh"

 # Never blocks a session: exit 0, but says why on stderr.
  [ "$status" -eq 0 ]
  [[ "$output" == *"kb git lock"*"$KB_GIT_LOCK"*"not pulling"* ]]
  [ "$(commits_now)" -eq "$BASE_COUNT" ]
}

@test "kb-auto-pull: fast-forwards once the lock is free" {
  advance_origin
  hold_lock 1
  export KB_AUTO_PULL_LOCK_WAIT=5

  run bash "$REPO_ROOT/hooks/kb-auto-pull.sh"

  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((BASE_COUNT + 1))" ]
}
