# The SessionEnd hook waits only 5s for the kb git lock, because it runs inside a 10s
# budget. The reconciler and kb-sync hold that lock for much longer, so SessionEnd
# commits can be skipped. kb-sync now commits that leftover drift itself, with the
# hook's filters, under the lock it already holds.

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  HOOK="$REPO_ROOT/hooks/kb-auto-commit.sh"
  SYNC="$REPO_ROOT/hooks/kb-sync.sh"
  export KB_GIT_LOCK="$HOME/.argus/kb-git.lock"
  mkdir -p "$(dirname "$KB_GIT_LOCK")"
  REMOTE="$HOME/remote.git"
  VAULT="$HOME/vault-a"
  OTHER="$HOME/other"

  git init -q --bare -b main "$REMOTE"
  git clone -q "$REMOTE" "$VAULT" 2>/dev/null
  git -C "$VAULT" config user.email "t@example.com"
  git -C "$VAULT" config user.name "T"
  mkdir -p "$VAULT/02.MEMORY/sessions" "$VAULT/.claude/mcp-memory"
  echo "- [A](a.md)" > "$VAULT/02.MEMORY/_index-a.md"
  echo '{"cursor":1}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  echo "first" > "$VAULT/note.md"
  git -C "$VAULT" add -A
  git -C "$VAULT" commit -q -m "base"
  echo "second" > "$VAULT/note.md"
  git -C "$VAULT" commit -q -am "edit note"
  git -C "$VAULT" push -q origin main

  git clone -q "$REMOTE" "$OTHER" 2>/dev/null
  git -C "$OTHER" config user.email "t@example.com"
  git -C "$OTHER" config user.name "T"
  HOLDER_PID=""
}

teardown() {
  [ -n "$HOLDER_PID" ] && kill "$HOLDER_PID" 2>/dev/null
  teardown_fake_home
}

# Holds the lock from another process for $1 seconds, as kb_lock_hooks.bats does.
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

release_lock() {
  kill "$HOLDER_PID" 2>/dev/null
  wait "$HOLDER_PID" 2>/dev/null || true
  HOLDER_PID=""
  flock -w 5 "$KB_GIT_LOCK" true
}

remote_head() { git -C "$REMOTE" rev-parse main; }

# The issue's "done when": drift left by a skipped SessionEnd commit reaches
# origin within one kb-sync interval, without another session ending.
@test "drift left by a skipped SessionEnd commit is committed and published by the next kb-sync run" {
  echo "wsl log" > "$VAULT/02.MEMORY/sessions/2026-10-12-wsl.md"
  echo "third" > "$VAULT/note.md"
  hold_lock 30
  KB_AUTO_COMMIT_LOCK_WAIT=1 run bash "$HOOK"
  [ "$status" -eq 1 ]
  [[ "$output" == *"COMMIT SKIPPED"* ]]
  release_lock
  local before ; before="$(remote_head)"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"committed leftover drift"* ]]
  [[ "$output" == *"pushed 1 commit(s)"* ]]
  [ "$(git -C "$REMOTE" show main:02.MEMORY/sessions/2026-10-12-wsl.md)" = "wsl log" ]
  [ "$(git -C "$REMOTE" show main:note.md)" = "third" ]
  [ "$(git -C "$REMOTE" rev-parse main~1)" = "$before" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "the drift commit skips stale replicas and generated files, as the SessionEnd hook does" {
  echo "first" > "$VAULT/note.md"   # an earlier committed version: a stale replica
  echo '{"cursor":9}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  echo "- [B](b.md)" > "$VAULT/02.MEMORY/_index-a.md"
  mkdir -p "$VAULT/.consolidation" && echo "{}" > "$VAULT/.consolidation/manifest.json"
  echo "real" > "$VAULT/real.md"

  run bash "$SYNC"
 # A refused replica is loud, exactly as it is at SessionEnd.
  [ "$status" -eq 1 ]
  [[ "$output" == *"REFUSING note.md"* ]]
  [ "$(git -C "$REMOTE" show --name-only --format= main)" = "real.md" ]
  [ "$(git -C "$REMOTE" show main:note.md)" = "second" ]
  [ "$(git -C "$VAULT" status --porcelain | sort)" = "$(printf ' M .claude/mcp-memory/context-reconcile-state.json\n M 02.MEMORY/_index-a.md\n M note.md\n?? .consolidation/' | sort)" ]
}

@test "flat layout: the drift commit leaves root MEMORY.md dirty as generated, and commits a hub edit" {
  mkdir -p "$VAULT/MEMORY" "$VAULT/TOPICS"
  echo "m" > "$VAULT/MEMORY/a.md"
  echo "- [A](MEMORY/a.md)" > "$VAULT/TOPICS/host-notes.md"
  echo "- [Homelab](TOPICS/host-notes.md)" > "$VAULT/MEMORY.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "flat base"
  git -C "$VAULT" push -q origin main
  echo "- [A](MEMORY/a.md) - hook" > "$VAULT/TOPICS/host-notes.md"
  echo "- [Homelab](TOPICS/host-notes.md) - hook" > "$VAULT/MEMORY.md"
  echo "real" > "$VAULT/real.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [ "$(git -C "$REMOTE" show --name-only --format= main | sort)" = "$(printf 'TOPICS/host-notes.md\nreal.md' | sort)" ]
  [ "$(git -C "$VAULT" status --porcelain)" = " M MEMORY.md" ]
}

# Syncthing delivers another machine's published files ahead of git. When a
# real local edit blocks the fast-forward, the clone is behind origin, and a
# commit there would put those copies on main as a fork (,.
@test "commits nothing onto a clone that could not take origin/main, so delivered copies never fork main" {
  echo "elsewhere" > "$OTHER/note.md"
  echo "published elsewhere" > "$OTHER/published.md"
  git -C "$OTHER" add -A
  git -C "$OTHER" commit -q -m "published elsewhere"
  git -C "$OTHER" push -q origin main
  cp "$OTHER/published.md" "$VAULT/published.md"
  echo "edited here" > "$VAULT/note.md"
  local head ; head="$(git -C "$VAULT" rev-parse HEAD)"

  run bash "$SYNC"
  [[ "$output" == *"not fast-forward"* ]]
  [[ "$output" == *"leaving drift uncommitted"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
  [ "$(cat "$VAULT/note.md")" = "edited here" ]
  [ "$(git -C "$REMOTE" show main:note.md)" = "elsewhere" ]
}

@test "the published-elsewhere filter leaves a path whose staged state is origin's" {
 # A local commit that never got pushed adds a file; Syncthing then deletes it
 # because origin never had it. The deletion is origin's state, not drift.
  echo "unpushed" > "$VAULT/unpushed.md"
  git -C "$VAULT" add unpushed.md
  git -C "$VAULT" commit -q -m "unpushed"
  rm "$VAULT/unpushed.md"
  echo "real" > "$VAULT/real.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [ "$(git -C "$VAULT" show --name-only --format= HEAD)" = "real.md" ]
  git -C "$REMOTE" cat-file -e main:unpushed.md
  [ "$(git -C "$VAULT" status --porcelain)" = " D unpushed.md" ]
}

@test "nothing runs without the lock: no commit, no push, drift left dirty" {
  echo "wsl log" > "$VAULT/02.MEMORY/sessions/2026-10-12-wsl.md"
  local head before
  head="$(git -C "$VAULT" rev-parse HEAD)"
  before="$(remote_head)"
  hold_lock 30

  KB_SYNC_LOCK_WAIT=1 run bash "$SYNC"
  [ "$status" -eq 1 ]
  [[ "$output" == *"$KB_GIT_LOCK"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
  [ "$(remote_head)" = "$before" ]
  [ "$(git -C "$VAULT" status --porcelain)" = "?? 02.MEMORY/sessions/" ]
}

@test "holds the lock while it commits the drift" {
  cat >"$VAULT/.git/hooks/pre-commit" <<EOF
#!/usr/bin/env bash
if flock -n "$KB_GIT_LOCK" true; then echo free; else echo held; fi >"$HOME/lock-at-commit"
EOF
  chmod +x "$VAULT/.git/hooks/pre-commit"
  echo "wsl log" > "$VAULT/02.MEMORY/sessions/2026-10-12-wsl.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [ "$(cat "$HOME/lock-at-commit")" = "held" ]
}

# the drift commit reached main with no check run.
# kb-sync now runs the vault's own scripts/check.sh against the exact tree it
# is about to publish, and refuses a commit that empties tracked files.

# install_check <body>: a vault scripts/check.sh already on origin/main.
install_check() {
  mkdir -p "$VAULT/scripts"
  printf '#!/usr/bin/env bash\n%s\n' "$1" > "$VAULT/scripts/check.sh"
  git -C "$VAULT" add scripts/check.sh
  git -C "$VAULT" commit -q -m "add check"
  git -C "$VAULT" push -q origin main
}

@test "a failing vault check leaves the drift uncommitted and unpushed" {
  install_check 'echo "check: FAIL at vault lint"; exit 1'
  echo "bad page" > "$VAULT/real.md"
  local head before
  head="$(git -C "$VAULT" rev-parse HEAD)"
  before="$(remote_head)"

  run bash "$SYNC"
  [ "$status" -eq 1 ]
  [[ "$output" == *"vault check failed"* ]]
  [[ "$output" == *"check: FAIL at vault lint"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
  [ "$(remote_head)" = "$before" ]
  [ "$(cat "$VAULT/real.md")" = "bad page" ]
  [ "$(git -C "$VAULT" status --porcelain)" = "?? real.md" ]
}

@test "a passing vault check runs on the tree being published, then the drift is pushed" {
  install_check 'cat real.md > "$CHECK_SEEN"; git rev-parse HEAD >> "$CHECK_SEEN"; echo "check: pass abc"'
  export CHECK_SEEN="$HOME/check-seen"
  echo "good page" > "$VAULT/real.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"pushed 1 commit(s)"* ]]
  [ "$(head -1 "$CHECK_SEEN")" = "good page" ]
  [ "$(tail -1 "$CHECK_SEEN")" = "$(remote_head)" ]
  [ "$(git -C "$VAULT" worktree list | wc -l)" -eq 1 ]
}

@test "a failed check leaves no scratch worktree behind" {
  install_check 'exit 1'
  echo "x" > "$VAULT/real.md"

  run bash "$SYNC"
  [ "$status" -eq 1 ]
  [ "$(git -C "$VAULT" worktree list | wc -l)" -eq 1 ]
}

@test "a vault check that outlives its timeout counts as a failure" {
  install_check 'sleep 30'
  echo "x" > "$VAULT/real.md"
  local before ; before="$(remote_head)"

  KB_SYNC_CHECK_TIMEOUT=1 run bash "$SYNC"
  [ "$status" -eq 1 ]
  [[ "$output" == *"vault check failed"* ]]
  [[ "$output" == *"timed out after 1s"* ]]
  [ "$(remote_head)" = "$before" ]
  [ "$(git -C "$VAULT" status --porcelain)" = "?? real.md" ]
}

@test "a drift commit that empties a tracked file is refused, and the check never runs" {
  install_check 'touch "$HOME/check-ran"; exit 0'
  : > "$VAULT/note.md"
  echo "real" > "$VAULT/real.md"
  local head before
  head="$(git -C "$VAULT" rev-parse HEAD)"
  before="$(remote_head)"

  run bash "$SYNC"
  [ "$status" -eq 1 ]
  [[ "$output" == *"empties tracked file"* ]]
  [[ "$output" == *"note.md"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
  [ "$(remote_head)" = "$before" ]
  [ ! -e "$HOME/check-ran" ]
  [ ! -s "$VAULT/note.md" ]
  [ "$(git -C "$VAULT" status --porcelain | sort)" = "$(printf ' M note.md\n?? real.md')" ]
}

@test "a new empty file is not a truncation" {
  install_check 'exit 0'
  : > "$VAULT/placeholder.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"pushed 1 commit(s)"* ]]
}

@test "a vault with no scripts/check.sh is committed, with the missing check logged" {
  echo "real" > "$VAULT/real.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"no scripts/check.sh"* ]]
  [[ "$output" == *"pushed 1 commit(s)"* ]]
}
