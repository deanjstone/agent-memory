#!/usr/bin/env bash
# Publishes local vault commits and pulls in other machines' work. Runs from
# kb-sync.timer, NOT from a session hook — the network half has no bounded
# runtime and must not sit inside a fixed hook budget.
#
# fetch + ff-only merge pulls in the other machine's commits without ever
# auto-resolving a real conflict: a non-fast-forward merge is left alone for a
# session or manual pass rather than risking an unattended bad merge. push then
# publishes local commits so divergence can't silently grow.
#
# Failures are LOUD, by design. The predecessor discarded stderr and exit status
# on all three network calls (`2>/dev/null || true`), so when it stopped working
# nothing recorded it. Everything here is logged with a timestamp, and a failed
# push exits non-zero so `systemctl --user status kb-sync` and the journal
# both show it.
set -uo pipefail

LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/argus"
LOG="${LOG_DIR}/kb-sync.log"
mkdir -p "$LOG_DIR"

log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" | tee -a "$LOG" >&2; }

rc=0

# Generated paths are origin-wins: put them back to HEAD's state so origin's
# copy can replace them, instead of the byte-match staging every other path gets.
absorb_generated() {
  local dir="$1" rel="$2"
  is_generated_path "$dir" "$rel" || return 1
  restore_generated "$dir" "$rel"
}

# Stage every incoming path whose working-tree state already equals
# origin/main's, so the fast-forward can take it (kb-absorb-lib.sh, shared
# with the filing agent, remote-host's kb-git-sync and the reconciler's reveal).
absorb_published() {
  kb_absorb_incoming "$1" origin/main absorb_generated
}

# Put a generated path back to HEAD's state so origin's copy can replace it.
# kb-auto-commit.sh leaves local regenerations dirty rather than committing
# them, and a dirty path blocks the fast-forward that would bring origin's.
restore_generated() {
  local dir="$1" rel="$2"
  if git -C "$dir" rev-parse -q --verify "HEAD:$rel" >/dev/null 2>&1; then
    git -C "$dir" checkout -q HEAD -- "$rel"
  else
    git -C "$dir" rm -q --cached --ignore-unmatch -- "$rel"
    rm -f -- "$dir/$rel"
  fi
}

# GENERATED_PATHS — files every machine regenerates from the store or the
# consolidation run, so origin's copy is always the one to keep — and the drift
# commit kb-auto-commit.sh makes at SessionEnd, filters and all.
# shellcheck source=hooks/kb-commit-lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/kb-commit-lib.sh"
# shellcheck source=hooks/kb-absorb-lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/kb-absorb-lib.sh"

# An index.lock older than this, with no git process working in the vault, was
# left by a git that died mid-write.
STALE_LOCK_SECONDS="${KB_STALE_LOCK_SECONDS:-1800}"

git_running_in() {
  local dir proc
 # /proc names the real directory; the vault path may be a symlink.
  dir="$(readlink -f "$1")"
  for proc in /proc/[0-9]*; do
    [ "$(cat "$proc/comm" 2>/dev/null)" = "git" ] || continue
    [ "$(readlink "$proc/cwd" 2>/dev/null)" = "$dir" ] && return 0
  done
  return 1
}

# a WSL restart killed a git process mid-write. Its empty
#.git/index.lock outlived it, and every `git add` after that failed — the
# SessionEnd hook logged "COMMIT FAILED … index.lock: File exists" for two days
# while nothing removed it. Every scripted writer of the vault holds the vault
# git lock, which this script holds too, so an old lock with no git process in
# the vault has no owner left.
clear_stale_index_lock() {
  local dir="$1" name="$2" lock age
  lock="$dir/.git/index.lock"
  [ -e "$lock" ] || return 0
  age=$(( $(date +%s) - $(stat -c %Y "$lock") ))
  [ "$age" -ge "$STALE_LOCK_SECONDS" ] || return 0
  if git_running_in "$dir"; then
    log "[$name] .git/index.lock is ${age}s old but a git process is still running in the vault — leaving it"
    return 0
  fi
  rm -f "$lock"
  log "[$name] removed a stale .git/index.lock (${age}s old, no git process running in the vault)"
}

# True when two blobs hold the same content once CRs are stripped.
same_but_eol() {
  local dir="$1" a="$2" b="$3"
  cmp -s <(git -C "$dir" cat-file blob "$a" | tr -d '\r') <(git -C "$dir" cat-file blob "$b" | tr -d '\r')
}

# True when some commit on base..origin/main held the given blob at the path.
held_earlier_upstream() {
  local dir="$1" base="$2" rel="$3" local_blob="$4" sha
  while IFS= read -r sha; do
    [ "$(git -C "$dir" rev-parse -q --verify "$sha:$rel" 2>/dev/null)" = "$local_blob" ] && return 0
  done < <(git -C "$dir" log --format=%H "$base..origin/main" -- "$rel")
  return 1
}

# Paths whose local-only content origin/main does not hold anywhere. A local
# blob counts as published when origin has the same blob at any path, because
# the filing agent moves 00.INBOX files into 02.MEMORY (or MEMORY/) unchanged, or when
# origin's blob at the same path differs only in line endings: a CRLF commit
# and an LF commit of one file are two blobs. A local
# deletion counts when origin lacks the path too. Generated paths never count.
#
# A local blob also counts when origin held it at the same path in any commit
# since the merge-base and has since moved on: the clone committed Syncthing's
# copy of an earlier origin version, and origin's tip is a later version of it.
# The daily *_sessions.md logs hit this whenever a SessionEnd commit lands
# between two publishes.
unique_local_paths() {
  local dir="$1" base rel local_blob upstream published
  base="$(git -C "$dir" merge-base HEAD origin/main)" || return 1
  published="$(git -C "$dir" ls-tree -r origin/main | awk '{ print $3 }' | sort -u)"
  while IFS= read -r -d '' rel; do
    is_generated_path "$dir" "$rel" && continue
    local_blob="$(git -C "$dir" rev-parse -q --verify "HEAD:$rel" 2>/dev/null)"
    upstream="$(git -C "$dir" rev-parse -q --verify "origin/main:$rel" 2>/dev/null)"
    if [ -z "$local_blob" ]; then
      [ -n "$upstream" ] && printf '%s\n' "$rel"
    elif grep -qxF "$local_blob" <<< "$published"; then
      continue
    elif [ -n "$upstream" ] && same_but_eol "$dir" "$local_blob" "$upstream"; then
      continue
    elif held_earlier_upstream "$dir" "$base" "$rel" "$local_blob"; then
      continue
    else
      printf '%s\n' "$rel"
    fi
  done < <(git -C "$dir" diff --name-only -z "$base" HEAD)
}

# Of the given local-only paths, those origin/main also changed since the
# merge-base: a real conflict a human must resolve. A path origin left alone,
# including a new file origin does not have, can be replayed onto origin as is.
conflicting_paths() {
  local dir="$1" unique="$2" base rel at_base upstream
  base="$(git -C "$dir" merge-base HEAD origin/main)" || return 1
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    at_base="$(git -C "$dir" rev-parse -q --verify "$base:$rel" 2>/dev/null)"
    upstream="$(git -C "$dir" rev-parse -q --verify "origin/main:$rel" 2>/dev/null)"
    [ "$at_base" = "$upstream" ] || printf '%s\n' "$rel"
  done <<< "$unique"
}

# Classify uncommitted paths for a reset to origin/main. A path origin leaves
# untouched survives `reset --keep` as it is, so it needs nothing. A path origin
# changes must already hold origin's bytes (Syncthing's copy), or be generated;
# those are printed as "normalize <path>" to be put back to HEAD first, which is
# all `reset --keep` needs to take them. Anything else is printed as
# "block <path>": a local edit the reset would lose.
classify_dirty_paths() {
  local dir="$1" rel incoming upstream
  incoming="$(git -C "$dir" diff --name-only HEAD origin/main)"
  while IFS= read -r -d '' rel; do
    if ! grep -qxF "$rel" <<< "$incoming"; then
      continue
    fi
    upstream="$(git -C "$dir" rev-parse -q --verify "origin/main:$rel" 2>/dev/null)"
    if is_generated_path "$dir" "$rel"; then
      printf 'normalize %s\n' "$rel"
    elif kb_blob_matches_ref "$dir" "$rel" origin/main; then
      printf 'normalize %s\n' "$rel"
    elif [ ! -e "$dir/$rel" ] && [ -z "$upstream" ]; then
      printf 'normalize %s\n' "$rel"
    else
      printf 'block %s\n' "$rel"
    fi
  done < <(git -C "$dir" diff --name-only -z HEAD; git -C "$dir" ls-files -o --exclude-standard -z)
}

# Reset a forked main to origin/main when that provably loses nothing, then
# replay on top any local-only change origin did not also make. Every other
# local-only commit's content must already be on origin, and every uncommitted
# path the reset would touch must already hold origin's bytes. The old tip is
# A replay is needed when new session logs keep landing on the fork, each one
# unique, so a reset alone is refused. A path both sides changed leaves the fork
# for a human.
heal_fork() {
  local dir="$1" name="$2" unique conflicts classified blockers rel tag count
  unique="$(unique_local_paths "$dir")"
  conflicts="$(conflicting_paths "$dir" "$unique")"
  if [ -n "$conflicts" ]; then
    log "[$name] fork has local content origin/main changed on both sides, not healing: $(paste -sd' ' <<< "$conflicts")"
    return 1
  fi
  classified="$(classify_dirty_paths "$dir")"
  blockers="$(sed -n 's/^block //p' <<< "$classified")"
  if [ -n "$blockers" ]; then
    log "[$name] uncommitted edits differ from origin/main, not healing: $(paste -sd' ' <<< "$blockers")"
    return 1
  fi

  count="$(git -C "$dir" rev-list --count origin/main..HEAD)"
  tag="backup/kb-sync-$(date +%Y%m%dT%H%M%S)"
  git -C "$dir" tag "$tag" HEAD || return 1
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    if git -C "$dir" rev-parse -q --verify "HEAD:$rel" >/dev/null 2>&1; then
      git -C "$dir" checkout -q HEAD -- "$rel"
    else
      git -C "$dir" rm -q --cached --ignore-unmatch -- "$rel"
      rm -f -- "$dir/$rel"
    fi
  done < <(sed -n 's/^normalize //p' <<< "$classified")
  local out
  if ! out="$(git -C "$dir" reset -q --keep origin/main 2>&1)"; then
    log "[$name] heal failed at reset --keep, old tip kept as ${tag}: ${out}"
    return 1
  fi
  if [ -z "$unique" ]; then
    log "[$name] healed a fork of ${count} redundant local commit(s) — reset to origin/main, old tip kept as ${tag}"
    return 0
  fi

  while IFS= read -r rel; do
    if git -C "$dir" rev-parse -q --verify "$tag:$rel" >/dev/null 2>&1; then
      git -C "$dir" checkout -q "$tag" -- "$rel"
    else
      git -C "$dir" rm -q -- "$rel"
    fi
  done <<< "$unique"
  if ! out="$(git -C "$dir" commit -q -m "chore: replay local-only vault changes onto origin/main" 2>&1)"; then
    log "[$name] REPLAY FAILED after reset to origin/main, old tip kept as ${tag}: ${out}"
    return 1
  fi
  log "[$name] healed a fork of ${count} local commit(s) — replayed $(grep -c . <<< "$unique") local-only path(s) onto origin/main, old tip kept as ${tag}"
}

# Commit what the SessionEnd hook left dirty. It waits only 5s for the lock
# inside its 10s budget, so a reconciler or kb-sync run holding the lock
# makes it skip, and its drift used to wait for whichever session ended next —
# repeated skips. This run already holds the lock and has
# no budget, so it commits the leftovers with the hook's own filters.
#
# Only on a clone that has taken origin/main. Behind or forked, a commit would
# put Syncthing's copies of origin's work on main as a fork; the drift
# stays on disk until the fork is reconciled.
commit_leftover_drift() {
  local dir="$1" name="$2" before status=0
  [ -n "$(git -C "$dir" status --porcelain)" ] || return 0
  if ! git -C "$dir" merge-base --is-ancestor origin/main HEAD; then
    log "[$name] not on origin/main, leaving drift uncommitted"
    return 0
  fi
  before="$(git -C "$dir" rev-parse HEAD)"
  commit_vault "$dir" "chore: auto-commit session drift left by a skipped SessionEnd $(date '+%Y-%m-%d %H:%M')" || status=1
  if [ "$(git -C "$dir" rev-parse HEAD)" != "$before" ]; then
    if verify_drift_commit "$dir" "$name" "$before"; then
      log "[$name] committed leftover drift: $(git -C "$dir" show --name-only --format= HEAD | grep -c .) file(s)"
    else
 # Mixed reset: the drift goes back to the working tree exactly as it was,
 # so nothing is lost and the next run (or a session) sees it again.
      git -C "$dir" reset -q "$before"
      log "[$name] drift commit refused, drift left uncommitted"
      status=1
    fi
  fi
  return "$status"
}

# The drift commit lands on main with no review, so it gets the gate every other
# push to main gets.
#
# Both refusals are loud (rc 1 -> the unit shows failed) and leave the drift on
# disk, uncommitted, so a human or the next session can fix it.
verify_drift_commit() {
  local dir="$1" name="$2" before="$3" emptied
  emptied="$(emptied_by_commit "$dir" "$before")"
  if [ -n "$emptied" ]; then
    log "[$name] REFUSING the drift commit — it empties tracked file(s), a truncation rather than an edit: $(paste -sd' ' <<< "$emptied")"
    return 1
  fi
  run_vault_check "$dir" "$name"
}

# Tracked files that were non-empty at <before> and are zero bytes at HEAD.
# A file that is new and empty is not a truncation.
emptied_by_commit() {
  local dir="$1" before="$2" empty
  empty="$(git -C "$dir" hash-object -t blob /dev/null)"
  git -C "$dir" diff --raw --no-abbrev --no-renames --diff-filter=M "$before" HEAD |
    awk -v empty="$empty" '$4 == empty && $3 != empty { sub(/^[^\t]*\t/, ""); print }'
}

# Runs the vault's own scripts/check.sh (the trunk gate: its CI steps in one
# command) on a scratch checkout of HEAD, the exact tree about to be pushed,
# so uncommitted leftovers on disk cannot change the verdict. A vault without
# the script cannot be checked: said loudly, not silently skipped.
KB_SYNC_CHECK_TIMEOUT="${KB_SYNC_CHECK_TIMEOUT:-240}"

run_vault_check() {
  local dir="$1" name="$2" scratch out status=0
  if ! git -C "$dir" cat-file -e HEAD:scripts/check.sh 2>/dev/null; then
    log "[$name] no scripts/check.sh in the vault — committing the drift unchecked"
    return 0
  fi
  if ! scratch="$(mktemp -d "${TMPDIR:-/tmp}/kb-sync-check.XXXXXX")"; then
    log "[$name] vault check failed: could not create a scratch directory"
    return 1
  fi
  if ! out="$(git -C "$dir" worktree add -q --detach "$scratch/tree" HEAD 2>&1)"; then
    log "[$name] vault check failed: could not check out HEAD to a scratch tree: ${out}"
    rm -rf -- "$scratch"
    git -C "$dir" worktree prune
    return 1
  fi
  out="$(cd "$scratch/tree" && timeout "$KB_SYNC_CHECK_TIMEOUT" bash scripts/check.sh 2>&1)" || status=$?
  git -C "$dir" worktree remove --force "$scratch/tree" 2>/dev/null
  rm -rf -- "$scratch"
  git -C "$dir" worktree prune
  if [ "$status" -eq 0 ]; then
    log "[$name] vault check passed: $(tail -n 1 <<< "$out")"
    return 0
  fi
  if [ "$status" -eq 124 ]; then
    log "[$name] vault check failed: timed out after ${KB_SYNC_CHECK_TIMEOUT}s"
  else
    log "[$name] vault check failed (exit ${status}); last lines:"
  fi
  tail -n 20 <<< "$out" | while IFS= read -r line; do log "[$name]   ${line}"; done
  return 1
}

sync_vault() {
  local dir="$1" name out
  name="$(basename "$dir")"
  [ -d "$dir/.git" ] || { log "[$name] skip — not a git repo"; return 0; }

  clear_stale_index_lock "$dir" "$name"

  if ! out="$(git -C "$dir" fetch origin main 2>&1)"; then
    log "[$name] FETCH FAILED: ${out}"
    rc=1
    return 0
  fi

  absorb_published "$dir"

 # A non-fast-forward is benign when it means real divergence a human should
 # reconcile. A fork made only of copies of origin's work is healed instead.
  if ! out="$(git -C "$dir" merge --ff-only origin/main 2>&1)"; then
    if git -C "$dir" merge-base --is-ancestor HEAD origin/main || ! heal_fork "$dir" "$name"; then
      log "[$name] not fast-forward, left for manual reconciliation: ${out}"
    fi
  fi

  commit_leftover_drift "$dir" "$name" || rc=1

  local ahead
  ahead="$(git -C "$dir" rev-list --count "@{u}.." 2>/dev/null || echo 0)"
  if [ "$ahead" -eq 0 ]; then
    log "[$name] up to date"
    return 0
  fi

  if out="$(git -C "$dir" push origin main 2>&1)"; then
    log "[$name] pushed ${ahead} commit(s)"
  else
    log "[$name] PUSH FAILED with ${ahead} commit(s) still local: ${out}"
    rc=1
  fi
}

# Serialize against the memory-consolidation run, which fetches, merges and pushes the
# same vault-a checkout from its own timer. This timer's interval drifts, so an observed
# schedule gap is not a guarantee of separation. Waiting rather
# than skipping: this run is seconds, and skipping would let divergence grow silently —
# the exact failure this script was rewritten to stop hiding.
LOCK_FILE="${KB_GIT_LOCK:-$HOME/.argus/kb-git.lock}"
mkdir -p "$(dirname "$LOCK_FILE")"
exec {lock_fd}>"$LOCK_FILE" || { log "cannot open lock file ${LOCK_FILE}"; exit 1; }
LOCK_WAIT="${KB_SYNC_LOCK_WAIT:-600}"
if ! flock --wait "$LOCK_WAIT" "$lock_fd"; then
  log "another git operation held ${LOCK_FILE} for over ${LOCK_WAIT}s — skipping this run"
  exit 1
fi

# KB_SYNC_VAULTS: colon-separated vault checkouts to sync.
IFS=: read -r -a KB_VAULTS <<< "${KB_SYNC_VAULTS:-${HOME}/vault-a:${HOME}/vault-b}"
for vault in "${KB_VAULTS[@]}"; do
  sync_vault "$vault"
done

exit "$rc"
