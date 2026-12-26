#!/usr/bin/env bash
# The one definition of "absorb synced files before fast-forwarding".
#
# Syncthing delivers another machine's published files into the live vault
# ahead of git: a changed file shows as dirty against HEAD, a new one as
# untracked, a moved one as missing. Git refuses to fast-forward over any of
# them even when the bytes are identical to the target. Staging exactly those
# paths lets the merge through, because an index entry that already matches the
# target is not a local change it can lose. Anything that differs from the
# target stays unstaged and still blocks.
#
# Sourced by every writer of a vault checkout, so the rule cannot drift between
# them:
# - hooks/kb-sync.sh, hooks/kb-commit-lib.sh (argus-config)
# - envs/remote-host/scripts/filing-agent-run.sh (argus-config)
# - services/kb-git-sync/kb-git-sync.sh (remote-host)
# - the WSL2 reconciler's reveal in memory-mcp (deanjstone/agent-memory), which runs it
# as `bash kb-absorb-lib.sh absorb <vault> [ref]`
#
# Library functions only; sourcing it changes no shell option. Callers hold the
# kb git lock where they take one.

# True when <rel> in <dir> is a regular file whose bytes equal <ref>'s blob at
# the same path.
#
# Hashing both raw and filtered: a file committed with CRLF before
# `* text=auto eol=lf` is byte-identical to its blob only raw, because the
# filtered hash normalises it to LF; a CRLF copy Syncthing delivered for an LF
# blob matches only filtered.
kb_blob_matches_ref() {
  local dir="$1" rel="$2" ref="${3:-origin/main}" upstream
  [ -f "$dir/$rel" ] || return 1
  upstream="$(git -C "$dir" rev-parse -q --verify "$ref:$rel" 2>/dev/null)" || return 1
  [ -n "$upstream" ] || return 1
  [ "$(git -C "$dir" hash-object --no-filters -- "$rel" 2>/dev/null)" = "$upstream" ] \
    || [ "$(git -C "$dir" hash-object -- "$rel" 2>/dev/null)" = "$upstream" ]
}

# Stage every path that differs between HEAD and <ref> and whose working-tree
# state already equals <ref>'s:
# - a file holding <ref>'s bytes is added;
# - a path gone from disk that <ref> deleted too has its deletion staged;
# - a path gone from disk that <ref> still holds is left, since git accepts a
# missing file it is about to rewrite;
# - everything else is left unstaged.
#
# An optional third argument names a function called as `handler <dir> <rel>`
# for each incoming path first. Returning 0 means it dealt with the path and the
# default is skipped for it (kb-sync restores generated paths this way).
#
# -z throughout: --name-only otherwise quotes and octal-escapes any path holding
# a non-ASCII character, which then matches no file on disk, and both vaults are
# full of them. Always returns 0; whether the merge then succeeds is the
# caller's to find out.
kb_absorb_incoming() {
  local dir="$1" ref="${2:-origin/main}" handler="${3:-}" rel
  while IFS= read -r -d '' rel; do
    if [ -n "$handler" ] && "$handler" "$dir" "$rel"; then
      continue
    fi
    if [ -f "$dir/$rel" ]; then
      kb_blob_matches_ref "$dir" "$rel" "$ref" && git -C "$dir" add -- "$rel"
    elif [ ! -e "$dir/$rel" ] && ! git -C "$dir" rev-parse -q --verify "$ref:$rel" >/dev/null 2>&1; then
      git -C "$dir" rm -q --cached --ignore-unmatch -- "$rel"
    fi
  done < <(git -C "$dir" diff --name-only -z HEAD "$ref")
  return 0
}

# Staged paths whose staged state already IS <ref>'s: the same blob, or absent
# on both sides. That is another machine's published work Syncthing delivered
# ahead of git, not this machine's drift. The commit-side mirror of
# kb_absorb_incoming: committing them forks main from origin/main, so the
# drift commit leaves them dirty for the fast-forward to absorb instead.
#
# Local refs only, no fetch, so a SessionEnd budget holds. Prints nothing when
# <ref> does not exist yet.
kb_staged_matching_ref() {
  local dir="$1" ref="${2:-origin/main}" file staged upstream
  git -C "$dir" rev-parse -q --verify "$ref" >/dev/null || return 0
  while IFS= read -r -d '' file; do
    staged="$(git -C "$dir" rev-parse -q --verify ":$file" 2>/dev/null)"
    upstream="$(git -C "$dir" rev-parse -q --verify "$ref:$file" 2>/dev/null)"
    [ "$staged" = "$upstream" ] && printf '%s\n' "$file"
  done < <(git -C "$dir" diff --cached --name-only -z)
}

# Run directly, for callers that are not shell (the TypeScript reconciler):
# kb-absorb-lib.sh absorb <vault> [ref]
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    absorb)
      [ -n "${2:-}" ] || { echo "usage: $0 absorb <vault> [ref]" >&2; exit 2; }
      kb_absorb_incoming "$2" "${3:-origin/main}"
      ;;
    *)
      echo "usage: $0 absorb <vault> [ref]" >&2
      exit 2
      ;;
  esac
fi
