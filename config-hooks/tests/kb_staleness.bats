# kb-staleness.sh notices when a vault has stopped publishing, without
# trusting kb-sync's own log or exit status.
#
# → 10-05: WSL2 kb-sync failed every 15 minutes for ~64 hours
# and nothing alerted. before it: 61 commits stranded for ~24h while the
# hook reported fine. Both were visible in git the whole time — local commits
# that origin did not have, getting older.

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  CHECK="$REPO_ROOT/hooks/kb-staleness.sh"
  REMOTE="$HOME/remote.git"
  VAULT="$HOME/vault-a"
  OTHER="$HOME/other"
  NOW="$(date +%s)"

  git init -q --bare -b main "$REMOTE"
  git clone -q "$REMOTE" "$VAULT" 2>/dev/null
  git -C "$VAULT" config user.email "t@example.com"
  git -C "$VAULT" config user.name "T"
  commit_at "$VAULT" base "$(( NOW - 30 * 86400 ))"
  git -C "$VAULT" push -q origin main

  git clone -q "$REMOTE" "$OTHER"
  git -C "$OTHER" config user.email "t@example.com"
  git -C "$OTHER" config user.name "T"

 # A machine that has been up for days, so uptime never caps the age.
  echo "864000.00 0.00" > "$HOME/uptime"
  export KB_STALENESS_UPTIME_FILE="$HOME/uptime"
  export KB_STALENESS_DIRS="$VAULT"
}

teardown() { teardown_fake_home; }

# Commit a new file in $1 named $2, dated $3 (epoch seconds).
commit_at() {
  echo "$2" > "$1/$2.md"
  git -C "$1" add -A
  GIT_COMMITTER_DATE="@$3" GIT_AUTHOR_DATE="@$3" git -C "$1" commit -q -m "$2"
}

hours_ago() { echo "$(( NOW - $1 * 3600 ))"; }

@test "healthy: everything published prints nothing, and a commit made minutes ago and not yet pushed is not stale" {
  run bash "$CHECK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]

  commit_at "$VAULT" fresh "$(( NOW - 600 ))"
  run bash "$CHECK"
  [ "$status" -eq 0 ] || { echo "case: a commit made minutes ago" >&2; return 1; }
  [ -z "$output" ] || { echo "case: a commit made minutes ago" >&2; return 1; }
}

@test "stale: a local commit unpublished past the threshold is reported" {
  commit_at "$VAULT" stuck1 "$(hours_ago 30)"
  commit_at "$VAULT" stuck2 "$(hours_ago 2)"
  run bash "$CHECK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"vault-a"* ]]
  [[ "$output" == *"2 unpublished commit(s)"* ]]
  [[ "$output" == *"oldest 30h"* ]]
}

@test "stale: judged against the real remote, not a tracking ref kb-sync could have faked" {
  commit_at "$VAULT" stuck "$(hours_ago 10)"
 # A local origin/main that claims the commit was pushed. ls-remote says otherwise.
  git -C "$VAULT" update-ref refs/remotes/origin/main HEAD
  run bash "$CHECK"
  [[ "$output" == *"1 unpublished commit(s)"* ]]
}

@test "threshold is configurable" {
  commit_at "$VAULT" stuck "$(hours_ago 3)"
  run bash "$CHECK"
  [ -z "$output" ]
  KB_STALE_HOURS=2 run bash "$CHECK"
  [[ "$output" == *"1 unpublished commit(s)"* ]]
}

@test "a freshly booted machine is not stale until sync has had the threshold to run" {
 # Committed at last night's SessionEnd, laptop slept before the timer fired.
  commit_at "$VAULT" overnight "$(hours_ago 9)"
  echo "120.00 0.00" > "$HOME/uptime"
  run bash "$CHECK"
  [ -z "$output" ]
  echo "$(( 5 * 3600 )).00 0.00" > "$HOME/uptime"
  run bash "$CHECK"
  [[ "$output" == *"oldest 5h"* ]]
}

@test "fork: diverged from origin is named, and counts only the local side" {
  commit_at "$OTHER" elsewhere "$(hours_ago 20)"
  git -C "$OTHER" push -q origin main
  git -C "$VAULT" fetch -q origin main
  commit_at "$VAULT" forked "$(hours_ago 12)"
  run bash "$CHECK"
  [[ "$output" == *"1 unpublished commit(s)"* ]]
  [[ "$output" == *"diverged from origin/main"* ]]
}

@test "no network: a healthy vault stays silent, and a stale one still reports from the tracking ref" {
  git -C "$VAULT" remote set-url origin "$HOME/does-not-exist.git"
  run bash "$CHECK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]

  commit_at "$VAULT" stuck "$(hours_ago 8)"
  run bash "$CHECK"
  [ "$status" -eq 0 ] || { echo "case: stale vault with no network" >&2; return 1; }
  [[ "$output" == *"1 unpublished commit(s)"* ]] || { echo "case: stale vault with no network" >&2; return 1; }
  [[ "$output" == *"remote unreachable"* ]] || { echo "case: stale vault with no network" >&2; return 1; }
}

@test "not pulling: origin moved and the vault has not fetched past the threshold, but a recent fetch is not reported even if origin has moved since" {
  commit_at "$OTHER" elsewhere "$(hours_ago 1)"
  git -C "$OTHER" push -q origin main
  touch -d "@$(hours_ago 7)" "$VAULT/.git/FETCH_HEAD"
  run bash "$CHECK"
  [[ "$output" == *"origin/main has moved"* ]]
  [[ "$output" == *"not fetched in 7h"* ]]

  touch "$VAULT/.git/FETCH_HEAD"
  run bash "$CHECK"
  [ -z "$output" ] || { echo "case: a recent fetch" >&2; return 1; }
}

@test "missing or non-git vaults are skipped silently" {
  mkdir -p "$HOME/plain"
  KB_STALENESS_DIRS="$HOME/plain $HOME/absent" run bash "$CHECK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "checks each vault and reports only the stale one" {
  git clone -q "$REMOTE" "$HOME/vault-b" 2>/dev/null
  commit_at "$VAULT" stuck "$(hours_ago 6)"
  KB_STALENESS_DIRS="$VAULT $HOME/vault-b" run bash "$CHECK"
  [[ "$output" == *"vault-a"* ]]
  [[ "$output" != *"vault-b"* ]]
}

@test "read-only: the check changes no ref, index or working tree" {
  commit_at "$VAULT" stuck "$(hours_ago 6)"
  before="$(git -C "$VAULT" for-each-ref; git --no-optional-locks -C "$VAULT" status --porcelain; stat -c %Y "$VAULT/.git/index")"
  run bash "$CHECK"
  after="$(git -C "$VAULT" for-each-ref; git --no-optional-locks -C "$VAULT" status --porcelain; stat -c %Y "$VAULT/.git/index")"
  [ "$before" = "$after" ]
}

@test "never fails session start, even with git missing from PATH" {
  PATH="/nonexistent" run /bin/bash "$CHECK"
  [ "$status" -eq 0 ]
}

# Syncthing conflict copies pile up unseen in the vault and are found only by
# chance.

conflict_copy() {
  mkdir -p "$(dirname "$VAULT/$1")"
  echo "stale" > "$VAULT/$1"
}

@test "conflicts: none present prints nothing, and git internals are not counted" {
  mkdir -p "$VAULT/.git/refs"
  echo x > "$VAULT/.git/refs/a.sync-conflict-20261023-082115-DEVICE2.md"
  run bash "$CHECK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "conflicts: Syncthing's own .stversions archive is not counted (deleting a copy archives it there as <name>~<timestamp>)" {
  mkdir -p "$VAULT/.stversions/MEMORY"
  echo old > "$VAULT/.stversions/MEMORY/fact_a.sync-conflict-20261023-082115-DEVICE2~20261101-074407.md"
  run bash "$CHECK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "conflicts: any copy is reported with the count, the vault, the newest device id and an example path" {
  conflict_copy "MEMORY/fact_a.sync-conflict-20261023-082115-DEVICE2.md"
  conflict_copy "TOPICS/afk.sync-conflict-20261023-082116-DEVICE2.md"
  conflict_copy "SOURCES/note.sync-conflict-20261025-013038-DEVICE1.md"
  run bash "$CHECK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Sync conflicts: vault-a has 3 Syncthing conflict cop"* ]]
  [[ "$output" == *"DEVICE2"* ]]
  [[ "$output" == *"DEVICE1"* ]]
  [[ "$output" == *"MEMORY/fact_a.sync-conflict-20261023-082115-DEVICE2.md"* ]]
}

@test "conflicts: a single copy is enough to report" {
  conflict_copy "notes/sample/page.sync-conflict-20261029-094500-DEVICE1.md"
  run bash "$CHECK"
  [[ "$output" == *"vault-a has 1 Syncthing conflict cop"* ]]
}

@test "conflicts: a name that merely mentions the phrase without the date and device shape is not counted" {
  conflict_copy "MEMORY/how_to_read_a_sync-conflict-copy.md"
  run bash "$CHECK"
  [ -z "$output" ]
}

@test "conflicts: each vault is counted separately and a clean one stays silent" {
  git clone -q "$REMOTE" "$HOME/vault-b" 2>/dev/null
  conflict_copy "MEMORY/fact_a.sync-conflict-20261023-082115-DEVICE2.md"
  KB_STALENESS_DIRS="$VAULT $HOME/vault-b" run bash "$CHECK"
  [[ "$output" == *"vault-a has 1"* ]]
  [[ "$output" != *"vault-b"* ]]
}

@test "conflicts: a vault that is not a git checkout is still counted" {
  mkdir -p "$HOME/plain"
  echo s > "$HOME/plain/a.sync-conflict-20261023-082115-DEVICE2.md"
  KB_STALENESS_DIRS="$HOME/plain" run bash "$CHECK"
  [[ "$output" == *"plain has 1 Syncthing conflict cop"* ]]
}

@test "conflicts: read-only, the copies are left where they are" {
  conflict_copy "MEMORY/fact_a.sync-conflict-20261023-082115-DEVICE2.md"
  run bash "$CHECK"
  [ -f "$VAULT/MEMORY/fact_a.sync-conflict-20261023-082115-DEVICE2.md" ]
}
