# kb-sync heals a fork whose local-only commits carry nothing origin lacks.
#
# two sessions committed session logs to different clones at
# the same moment, Syncthing carried one machine's files to the other, and the
# WSL2 SessionEnd hook committed the copies on top of a tip origin had already
# moved past. kb-sync only fast-forwards, so it logged "not fast-forward"
# every 15 minutes for three days while the clone fell 66 commits behind — with
# zero unique content in the 3 local commits. Same shape on 09-30 and 10-01,
# each fixed by a hand reset. The heal is that hand reset, gated on proving the
# reset loses nothing.
#
# The same day a WSL restart killed a git process mid-write and left
#.git/index.lock behind; every later `git add` failed until a human removed it.

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  SYNC="$REPO_ROOT/hooks/kb-sync.sh"
  REMOTE="$HOME/remote.git"
  VAULT="$HOME/vault-a"
  OTHER="$HOME/other"

  git init -q --bare -b main "$REMOTE"
  git clone -q "$REMOTE" "$VAULT" 2>/dev/null
  git -C "$VAULT" config user.email "t@example.com"
  git -C "$VAULT" config user.name "T"
  mkdir -p "$VAULT/00.INBOX" "$VAULT/02.MEMORY" "$VAULT/.claude/mcp-memory"
  echo "staged memory" > "$VAULT/00.INBOX/fact_x.md"
  echo "old briefing" > "$VAULT/00.INBOX/2026-09-01_daily-briefing.md"
  echo "- [X](02.MEMORY/fact_x.md)" > "$VAULT/02.MEMORY/_index-a.md"
  echo '{"cursor":1}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  echo "body" > "$VAULT/note.md"
  git -C "$VAULT" add -A
  git -C "$VAULT" commit -q -m "base"
  git -C "$VAULT" push -q origin main

  git clone -q "$REMOTE" "$OTHER"
  git -C "$OTHER" config user.email "t@example.com"
  git -C "$OTHER" config user.name "T"
}

teardown() { teardown_fake_home; }

# Another machine publishes: files the inbox, regenerates the index and marker,
# retires an old briefing, and commits its own session log.
other_publishes() {
  mkdir -p "$OTHER/02.MEMORY/sessions"
  git -C "$OTHER" mv 00.INBOX/fact_x.md 02.MEMORY/fact_x.md
  echo "- [X](02.MEMORY/fact_x.md) — filed" > "$OTHER/02.MEMORY/_index-a.md"
  echo '{"cursor":7}' > "$OTHER/.claude/mcp-memory/context-reconcile-state.json"
  git -C "$OTHER" rm -q 00.INBOX/2026-09-01_daily-briefing.md
  echo "host-b log" > "$OTHER/02.MEMORY/sessions/2026-10-02-host-b.md"
  git -C "$OTHER" add -A
  git -C "$OTHER" commit -q -m "published elsewhere"
  git -C "$OTHER" push -q origin main
}

# What the SessionEnd hook did on 10-02: commit Syncthing's copies of the
# other machine's work, plus its own regenerated index and marker, locally.
local_commits_copies() {
  mkdir -p "$VAULT/02.MEMORY/sessions"
  echo "host-b log" > "$VAULT/02.MEMORY/sessions/2026-10-02-host-b.md"
  rm "$VAULT/00.INBOX/2026-09-01_daily-briefing.md"
  echo "- [X](02.MEMORY/fact_x.md) — local regen" > "$VAULT/02.MEMORY/_index-a.md"
  echo '{"cursor":5}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  git -C "$VAULT" add -A
  git -C "$VAULT" commit -q -m "chore: auto-commit session drift"
}

assert_on_origin_and_clean() {
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$VAULT" rev-parse origin/main)" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "heals a fork whose local commits are all copies of origin's content" {
  other_publishes
  local_commits_copies
  local forked ; forked="$(git -C "$VAULT" rev-parse HEAD)"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"healed a fork of 1 redundant local commit(s)"* ]]
  assert_on_origin_and_clean
 # The discarded commits stay reachable, named in the log line.
  [ "$(git -C "$VAULT" for-each-ref --format='%(objectname)' 'refs/tags/backup/kb-sync-*')" = "$forked" ]
  [[ "$output" == *"backup/kb-sync-"* ]]
}

@test "a local edit whose content origin holds at a moved path counts as redundant" {
 # Inbox edits whose bytes origin has already filed into 02.MEMORY. Same blob, different path.
  other_publishes
  echo "staged memory, revised" > "$OTHER/02.MEMORY/fact_x.md"
  git -C "$OTHER" commit -q -am "revise the filed memory"
  git -C "$OTHER" push -q origin main
  echo "staged memory, revised" > "$VAULT/00.INBOX/fact_x.md"
  git -C "$VAULT" commit -q -am "chore: auto-commit session drift"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"healed a fork"* ]]
  assert_on_origin_and_clean
}

# WSL2 forked for a day because every SessionEnd
# committed a new session log on top of the fork, and those logs are genuinely
# unique, so the heal refused. Local-only changes on paths origin left alone are
# replayed onto origin/main instead.
@test "replays a new session log onto origin/main and publishes it" {
  other_publishes
  local_commits_copies
  echo "wsl log" > "$VAULT/02.MEMORY/sessions/2026-10-07-wsl.md"
  git -C "$VAULT" add -A
  git -C "$VAULT" commit -q -m "chore: auto-commit session drift"
  local upstream ; upstream="$(git -C "$OTHER" rev-parse HEAD)"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"replayed 1 local-only path(s) onto origin/main"* ]]
  [[ "$output" == *"pushed 1 commit(s)"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD^)" = "$upstream" ]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$REMOTE" rev-parse main)" ]
  [ "$(git -C "$VAULT" show --name-only --format= HEAD)" = "02.MEMORY/sessions/2026-10-07-wsl.md" ]
  [ "$(git -C "$VAULT" show HEAD:02.MEMORY/_index-a.md)" = "- [X](02.MEMORY/fact_x.md) — filed" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
  [ -n "$(git -C "$VAULT" tag -l 'backup/kb-sync-*')" ]
}

@test "replays an edit and a deletion on paths origin did not change" {
  echo "retire me" > "$VAULT/old.md"
  git -C "$VAULT" add old.md && git -C "$VAULT" commit -q -m "add old" && git -C "$VAULT" push -q origin main
  git -C "$OTHER" pull -q --ff-only
  other_publishes
  echo "edited here" > "$VAULT/note.md"
  git -C "$VAULT" rm -q old.md
  git -C "$VAULT" commit -q -am "chore: auto-commit session drift"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"replayed"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$REMOTE" rev-parse main)" ]
  [ "$(git -C "$VAULT" show HEAD:note.md)" = "edited here" ]
  if git -C "$VAULT" cat-file -e HEAD:old.md; then return 1; fi
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "a local edit to a path origin also changed is left alone, loudly" {
  other_publishes
  echo "edited elsewhere" > "$OTHER/note.md"
  git -C "$OTHER" commit -q -am "edit the note"
  git -C "$OTHER" push -q origin main
  echo "edited here" > "$VAULT/note.md"
  git -C "$VAULT" commit -q -am "chore: auto-commit session drift"
  local head ; head="$(git -C "$VAULT" rev-parse HEAD)"

  run bash "$SYNC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"changed on both sides, not healing: note.md"* ]]
  [[ "$output" == *"not fast-forward"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
  [ "$(cat "$VAULT/note.md")" = "edited here" ]
  [ -z "$(git -C "$VAULT" tag -l 'backup/kb-sync-*')" ]
}

@test "a new file both sides added with different content is left alone" {
  other_publishes
  echo "mine" > "$VAULT/02.MEMORY/sessions-clash.md"
  echo "theirs" > "$OTHER/02.MEMORY/sessions-clash.md"
  git -C "$OTHER" add -A && git -C "$OTHER" commit -q -m "theirs"
  git -C "$OTHER" push -q origin main
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "chore: auto-commit session drift"
  local head ; head="$(git -C "$VAULT" rev-parse HEAD)"

  run bash "$SYNC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"sessions-clash.md"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
}

@test "a local file that differs from origin's only by line endings counts as redundant" {
 # One side commits LF, the other CRLF, at the same paths.
  git -C "$OTHER" config core.autocrlf false
  mkdir -p "$OTHER/07.LOGS" "$VAULT/07.LOGS"
  printf 'briefing\r\nbody\r\n' > "$OTHER/07.LOGS/briefing.md"
  git -C "$OTHER" add -A && git -C "$OTHER" commit -q -m "briefings, CRLF"
  git -C "$OTHER" push -q origin main
  printf 'briefing\nbody\n' > "$VAULT/07.LOGS/briefing.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "chore: auto-commit session drift"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"healed a fork of 1 redundant local commit(s)"* ]]
  assert_on_origin_and_clean
}

@test "heals over Syncthing's copies in the working tree and keeps unrelated drift" {
  other_publishes
  local_commits_copies
 # Syncthing has also delivered the rest of origin's state, uncommitted.
  mkdir -p "$VAULT/02.MEMORY"
  rm "$VAULT/00.INBOX/fact_x.md"
  echo "staged memory" > "$VAULT/02.MEMORY/fact_x.md"
  echo "- [X](02.MEMORY/fact_x.md) — filed" > "$VAULT/02.MEMORY/_index-a.md"
  echo '{"cursor":7}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
 # And a session is mid-write on a path origin never touched.
  echo "in progress" > "$VAULT/draft.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"healed a fork"* ]]
 # Since an earlier incident the drift is committed on top of the healed tip and
 # published in the same run, rather than waiting for a SessionEnd.
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$REMOTE" rev-parse main)" ]
  [ "$(git -C "$REMOTE" show main:draft.md)" = "in progress" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "does not heal over an uncommitted edit that differs from origin on an incoming path" {
  other_publishes
  echo "edited elsewhere" > "$OTHER/note.md"
  git -C "$OTHER" commit -q -am "edit the note"
  git -C "$OTHER" push -q origin main
  local_commits_copies
  echo "edited here, never published" > "$VAULT/note.md"
  local head ; head="$(git -C "$VAULT" rev-parse HEAD)"

  run bash "$SYNC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"note.md"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
  [ "$(cat "$VAULT/note.md")" = "edited here, never published" ]
}

@test "heals and keeps an uncommitted edit on a path origin did not change" {
  other_publishes
  local_commits_copies
  echo "edited here" > "$VAULT/note.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"healed a fork"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$VAULT" rev-parse origin/main)" ]
  [ "$(cat "$VAULT/note.md")" = "edited here" ]
}

@test "leaves a fresh index.lock alone, but removes a stale one left by a killed git process and then syncs" {
  : > "$VAULT/.git/index.lock"

  run bash "$SYNC"
  [ -e "$VAULT/.git/index.lock" ]
  [[ "$output" != *"removed a stale"* ]]

  other_publishes
  touch -d '2 hours ago' "$VAULT/.git/index.lock"

  run bash "$SYNC"
  [ "$status" -eq 0 ] || { echo "case: stale index.lock" >&2; return 1; }
  [[ "$output" == *"removed a stale .git/index.lock"* ]] || { echo "case: stale index.lock" >&2; return 1; }
  [ ! -e "$VAULT/.git/index.lock" ] || { echo "case: stale index.lock" >&2; return 1; }
  assert_on_origin_and_clean
}

@test "fast-forwards over a local regeneration of a generated file" {
  other_publishes
  echo "- [X](02.MEMORY/fact_x.md) — local regen" > "$VAULT/02.MEMORY/_index-a.md"

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  assert_on_origin_and_clean
}

# "done when": a SessionEnd commit made while origin/main has
# moved, holding a new session log, regenerated generated files and an
# EOL-only variant, lands on origin with no human step.
@test "a SessionEnd commit on a stale origin ref reaches origin unattended" {
  git -C "$OTHER" config core.autocrlf false
  mkdir -p "$OTHER/07.LOGS"
  printf 'briefing\r\nbody\r\n' > "$OTHER/07.LOGS/briefing.md"
  other_publishes   # also commits the CRLF briefing; VAULT has not fetched
  mkdir -p "$VAULT/02.MEMORY/sessions" "$VAULT/07.LOGS"
  echo "host-b log" > "$VAULT/02.MEMORY/sessions/2026-10-02-host-b.md"
  printf 'briefing\nbody\n' > "$VAULT/07.LOGS/briefing.md"
  echo "- [X](02.MEMORY/fact_x.md) — local regen" > "$VAULT/02.MEMORY/_index-a.md"
  echo '{"cursor":5}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  echo "wsl log" > "$VAULT/02.MEMORY/sessions/2026-10-07-wsl.md"

  run bash "$REPO_ROOT/hooks/kb-auto-commit.sh"
  [ "$status" -eq 0 ]
  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"replayed 1 local-only path(s)"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$REMOTE" rev-parse main)" ]
  [ "$(git -C "$REMOTE" show main:02.MEMORY/sessions/2026-10-07-wsl.md)" = "wsl log" ]
  [ "$(git -C "$VAULT" show HEAD:02.MEMORY/_index-a.md)" = "- [X](02.MEMORY/fact_x.md) — filed" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

# origin published a session log, Syncthing
# delivered it and the SessionEnd hook committed the copy before any fetch, then
# origin appended to the same file. The local blob is origin's earlier version,
# not a local edit, so origin's later version wins and nothing is replayed.
@test "a local copy of an earlier origin version of a file origin later appended to counts as redundant" {
  echo "first session" > "$OTHER/00.INBOX/2026-10-17_sessions.md"
  git -C "$OTHER" add -A && git -C "$OTHER" commit -q -m "publish sessions log"
  git -C "$OTHER" push -q origin main
  echo "first session" > "$VAULT/00.INBOX/2026-10-17_sessions.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "chore: auto-commit session drift"
  echo "second session" >> "$OTHER/00.INBOX/2026-10-17_sessions.md"
  git -C "$OTHER" commit -q -am "append to sessions log"
  git -C "$OTHER" push -q origin main

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"healed a fork of 1 redundant local commit(s)"* ]]
  [[ "$output" != *"replayed"* ]]
  assert_on_origin_and_clean
  [ "$(git -C "$VAULT" show HEAD:00.INBOX/2026-10-17_sessions.md)" = "$(printf 'first session\nsecond session')" ]
}

@test "a local edit to a file origin appended to after the fork still refuses" {
  echo "first session" > "$OTHER/00.INBOX/2026-10-17_sessions.md"
  git -C "$OTHER" add -A && git -C "$OTHER" commit -q -m "publish sessions log"
  git -C "$OTHER" push -q origin main
  printf 'first session\nlocal-only line\n' > "$VAULT/00.INBOX/2026-10-17_sessions.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "chore: auto-commit session drift"
  echo "second session" >> "$OTHER/00.INBOX/2026-10-17_sessions.md"
  git -C "$OTHER" commit -q -am "append to sessions log"
  git -C "$OTHER" push -q origin main
  local head ; head="$(git -C "$VAULT" rev-parse HEAD)"

  run bash "$SYNC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"changed on both sides, not healing: 00.INBOX/2026-10-17_sessions.md"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$head" ]
  [ -z "$(git -C "$VAULT" tag -l 'backup/kb-sync-*')" ]
}
