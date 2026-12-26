#!/usr/bin/env bash
# Commits any dirty files in vault-a and vault-b on SessionEnd. LOCAL ONLY —
# no network. Sessions and hooks write to these vaults continuously; committing
# on SessionEnd keeps that drift out of the working tree so the sync timer has
# something coherent to publish.
#
# Network sync runs on its own timer (kb-sync.timer -> kb-sync.sh): a SessionEnd hook has a
# short timeout. A failing commit must be loud, matching kb-sync.sh.
set -uo pipefail

LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/argus"
LOG="${LOG_DIR}/kb-sync.log"
mkdir -p "$LOG_DIR"

log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" | tee -a "$LOG" >&2; }

rc=0

# GENERATED_PATHS, the three drift filters and commit_vault itself, shared with
# kb-sync.sh, which commits whatever a skipped SessionEnd leaves behind.
# shellcheck source=hooks/kb-commit-lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/kb-commit-lib.sh"

# Take the machine-wide kb git lock — the same
# flock(2) lock kb-sync.sh, memory-mcp's mirror writes, the reconciler and
# the remote-host runners hold. Without it, `git add -A` here can sweep up a
# memory_remember's half-written files or commit into the middle of a
# kb-sync fast-forward.
#
# The wait is short because this runs inside a 10s SessionEnd hook budget: a
# hook killed mid-wait reports nothing at all. On contention, skip LOUDLY and
# leave the drift dirty — nothing is lost: kb-sync.sh commits it with the
# same filters on its next run, at most 15 minutes away, rather than leaving it
# for whichever session ends next. One lock across both
# vaults, as kb-sync.sh does.
LOCK_FILE="${KB_GIT_LOCK:-$HOME/.argus/kb-git.lock}"
LOCK_WAIT="${KB_AUTO_COMMIT_LOCK_WAIT:-5}"
mkdir -p "$(dirname "$LOCK_FILE")"
exec {lock_fd}>"$LOCK_FILE" || { log "COMMIT SKIPPED — cannot open the kb git lock ${LOCK_FILE}"; exit 1; }
if ! flock --wait "$LOCK_WAIT" "$lock_fd"; then
  log "COMMIT SKIPPED — another writer held the kb git lock ${LOCK_FILE} for over ${LOCK_WAIT}s; drift left for the next kb-sync run"
  exit 1
fi

message="chore: auto-commit session drift $(date '+%Y-%m-%d %H:%M')"
commit_vault "$HOME/vault-a" "$message" || rc=1
commit_vault "${HOME}/vault-b" "$message" || rc=1

exit "$rc"
