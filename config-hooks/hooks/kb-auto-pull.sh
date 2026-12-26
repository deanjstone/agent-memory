#!/usr/bin/env bash
# Fast-forwards vault-a and vault-b from origin/main on SessionStart, so a
# same-session OpenWiki PR merge (or any other remote change) is reflected
# locally before sync-files-to-supabase.js indexes the vault. WSL2-only,
# mirroring kb-auto-commit.sh's SessionEnd scope.
#
# Fast-forward only: if the local branch has diverged (e.g. unpushed commits
# from kb-auto-commit.sh, or an in-progress local edit), this surfaces the
# divergence on stderr and leaves the working tree untouched rather than
# rebasing or merging on the user's behalf.
set -uo pipefail

pull_if_clean() {
  local dir="$1"
  [ -d "$dir/.git" ] || return 0

  git -C "$dir" fetch --quiet origin main 2>/dev/null || return 0

  local local_ref remote_ref base_ref
  local_ref="$(git -C "$dir" rev-parse main 2>/dev/null)" || return 0
  remote_ref="$(git -C "$dir" rev-parse origin/main 2>/dev/null)" || return 0

 # Already current.
  [ "$local_ref" = "$remote_ref" ] && return 0

  base_ref="$(git -C "$dir" merge-base main origin/main 2>/dev/null)" || return 0

  if [ "$local_ref" != "$base_ref" ]; then
 # Local main has commits origin/main doesn't (e.g. an unpushed
 # kb-auto-commit.sh commit) — do not touch it. Surface, don't resolve.
    echo "kb-auto-pull: ${dir} has diverged from origin/main — not pulling. Push or rebase manually." >&2
    return 0
  fi

  git -C "$dir" merge --ff-only --quiet origin/main
}

# The machine-wide kb git lock, shared with
# kb-sync.sh, kb-auto-commit.sh, memory-mcp and the remote-host runners, so
# this fast-forward never lands in the middle of another writer's commit or
# publish. A short wait inside the 10s SessionStart budget; on contention, say
# so on stderr and skip — kb-sync.timer fast-forwards on its next run, and a
# session must never be blocked from starting.
LOCK_FILE="${KB_GIT_LOCK:-$HOME/.argus/kb-git.lock}"
LOCK_WAIT="${KB_AUTO_PULL_LOCK_WAIT:-5}"
mkdir -p "$(dirname "$LOCK_FILE")"
if ! exec {lock_fd}>"$LOCK_FILE"; then
  echo "kb-auto-pull: cannot open the kb git lock ${LOCK_FILE} — not pulling." >&2
  exit 0
fi
if ! flock --wait "$LOCK_WAIT" "$lock_fd"; then
  echo "kb-auto-pull: another writer held the kb git lock ${LOCK_FILE} for over ${LOCK_WAIT}s — not pulling; kb-sync will." >&2
  exit 0
fi

# The lock covers both vaults and is held until both are done, so they can pull together.
pull_if_clean "$HOME/vault-a" &
pull_if_clean "${HOME}/vault-b" &
wait

exit 0
