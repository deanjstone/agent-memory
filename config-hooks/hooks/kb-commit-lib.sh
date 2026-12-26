#!/usr/bin/env bash
# Sourced, not run. The drift commit shared by the two scripts that commit
# session drift into vault-a and vault-b: kb-auto-commit.sh at SessionEnd,
# and kb-sync.sh for whatever a skipped SessionEnd left behind
# One copy, so the filters below cannot drift apart
# between the two writers.
#
# The caller must define log and hold the kb git lock before calling
# commit_vault.

# shellcheck source=hooks/kb-absorb-lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/kb-absorb-lib.sh"

# Files every machine regenerates from the store or the consolidation run:
# the reconciler marker (ADR-006), the theme indexes, consolidation state.
# kb-sync.sh treats them as origin-wins, and uses this same definition.
# Their writers commit them; a copy committed by the drift commit is a local
# regeneration with no content of its own, and it forks main from origin/main.
#
# Left dirty, not reverted: kb-sync puts them back to HEAD only when origin
# changes them, so nothing a writer is still about to commit is lost.
GENERATED_PATHS='^(\.claude/mcp-memory/context-reconcile-state\.json|02\.MEMORY/_index-[^/]*\.md|\.consolidation/.*)$'

# The flat memory layout regenerates root MEMORY.md (the list of
# broad hubs) instead of the theme indexes. The TOPICS/ hubs are deliberately
# NOT generated paths: each holds a hand-written summary, and
# origin-wins would throw away an owner's edit to it. A vault is flat iff
# <vault>/MEMORY is a directory; in a legacy vault root MEMORY.md stays
# ordinary content.
FLAT_GENERATED_PATHS='^MEMORY\.md$'

# True when <rel> in the vault <dir> is a generated path under its layout.
is_generated_path() {
  local dir="$1" rel="$2"
  [[ "$rel" =~ $GENERATED_PATHS ]] && return 0
  [ -d "$dir/MEMORY" ] && [[ "$rel" =~ $FLAT_GENERATED_PATHS ]] && return 0
  return 1
}

# Staged paths that are generated files.
generated_staged() {
  local dir="$1" file
  while IFS= read -r -d '' file; do
    is_generated_path "$dir" "$file" && printf '%s\n' "$file"
  done < <(git -C "$dir" diff --cached --name-only -z)
}

# How far back to look for a file's earlier content. A stale replica is almost
# always a recent version — Syncthing delivers what another device last had, not
# something from months ago — so this stays small deliberately.
REGRESSION_DEPTH=8

# Above this many modified tracked files, skip the check rather than risk the
# 10s SessionEnd budget; network round-trips can otherwise leave commits unpushed. A dirty set that large is itself worth reporting.
REGRESSION_MAX_CANDIDATES=40

# Files whose working-tree content equals an EARLIER committed version of
# themselves — a content regression.
#
# Syncthing delivers file content independently of git. When a
# device that has not pulled sends its copy of a file someone else changed, the
# stale copy lands over the current one and reads as a deliberate edit. `git
# add -A` then commits it, and because this hook is the standing exemption from
# the branch-and-PR rule, a reviewed and merged change is reverted on main with
# a message that says `chore`. That happened to an earlier incident.
#
# Deletion-shaped detection was tried against the real incident and does not
# work: of the two reverted files, CLAUDE.md was a pure deletion but INDEX.md
# swapped new wording for old, 2 added and 3 removed. What both share is that
# the resulting content is a blob the file already had. That is the signature.
#
# Local history only — no fetch, so the network cost that broke this hook before
# is not reintroduced.
regressed_files() {
  local dir="$1" candidates count file current current_raw older sha
  candidates="$(git -C "$dir" diff --name-only HEAD 2>/dev/null)"
  [ -n "$candidates" ] || return 0

  count="$(printf '%s\n' "$candidates" | grep -c .)"
  if [ "$count" -gt "$REGRESSION_MAX_CANDIDATES" ]; then
    log "[$(basename "$dir")] $count modified tracked file(s) — skipping the regression check to stay inside the SessionEnd budget"
    return 0
  fi

  while IFS= read -r file; do
    [ -n "$file" ] || continue
    [ -f "$dir/$file" ] || continue
 # Both raw and filtered: a file committed with CRLF before
 # `* text=auto eol=lf` matches its old blob only raw, because the filtered
 # hash normalises it to LF; a CRLF copy of an LF blob matches only filtered.
    current="$(git -C "$dir" hash-object -- "$dir/$file" 2>/dev/null)" || continue
    current_raw="$(git -C "$dir" hash-object --no-filters -- "$dir/$file" 2>/dev/null)" || continue
    while IFS= read -r sha; do
      [ -n "$sha" ] || continue
      older="$(git -C "$dir" rev-parse "$sha:$file" 2>/dev/null)" || continue
      if [ "$older" = "$current" ] || [ "$older" = "$current_raw" ]; then
        printf '%s\n' "$file"
        break
      fi
    done < <(git -C "$dir" log --format=%H -n "$REGRESSION_DEPTH" --skip=1 HEAD -- "$file" 2>/dev/null)
  done < <(printf '%s\n' "$candidates")
}

# Staged paths whose staged state already IS origin/main's — another machine's
# published work that Syncthing delivered ahead of git, not this machine's drift.
#
# Committing them forks main from origin/main: the same change now exists as
# two commits, kb-sync's ff-only merge refuses, and every later session adds
# another fork commit. That is what happened on (5 local commits,
# zero unique content). Left dirty instead, kb-sync absorbs them into its
# fast-forward. The rule lives in kb-absorb-lib.sh, the commit-side mirror
# of the absorb step.
published_elsewhere() {
  kb_staged_matching_ref "$1" origin/main
}

# Commits the dirty files in one vault, minus the three filters above, with the
# given message. Returns non-zero when a file was refused or git failed, so the
# caller can exit loudly; the rest of the drift is still committed.
commit_vault() {
  local dir="$1" message="$2" name out status=0
  name="$(basename "$dir")"
  [ -d "$dir/.git" ] || return 0
  [ -n "$(git -C "$dir" status --porcelain)" ] || return 0

  if ! out="$(git -C "$dir" add -A 2>&1)"; then
    log "[$name] COMMIT FAILED at git add: ${out}"
    return 1
  fi

 # Unstage anything that looks like a stale replica, leaving it dirty in the
 # working tree. Nothing is lost either way: a genuine edit stays on disk to be
 # committed deliberately, and a stale replica is resolved by the next sync or
 # a checkout. What changes is that it is named and visible instead of landing
 # on main as `chore`.
  local regressed skipped=0
  regressed="$(regressed_files "$dir")"
  if [ -n "$regressed" ]; then
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      log "[$name] REFUSING ${file} — its content matches an earlier commit of itself, so this is a stale replica rather than an edit"
      git -C "$dir" reset -q HEAD -- "$file" 2>/dev/null
      skipped=$((skipped + 1))
    done <<< "$regressed"
    status=1
  fi

  local generated
  generated="$(generated_staged "$dir")"
  if [ -n "$generated" ]; then
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      git -C "$dir" reset -q HEAD -- "$file" 2>/dev/null
      skipped=$((skipped + 1))
    done <<< "$generated"
  fi

  local published
  published="$(published_elsewhere "$dir")"
  if [ -n "$published" ]; then
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      git -C "$dir" reset -q HEAD -- "$file" 2>/dev/null
      skipped=$((skipped + 1))
    done <<< "$published"
    log "[$name] leaving $(printf '%s\n' "$published" | grep -c .) file(s) for kb-sync — already on origin/main, delivered ahead of git"
  fi

  if [ -z "$(git -C "$dir" diff --cached --name-only)" ]; then
    log "[$name] nothing left to commit after skipping ${skipped} file(s)"
    return "$status"
  fi
  if ! out="$(git -C "$dir" commit -q -m "$message" 2>&1)"; then
    log "[$name] COMMIT FAILED: ${out}"
    log "[$name] $(git -C "$dir" status --porcelain | wc -l) file(s) left uncommitted"
    return 1
  fi
  return "$status"
}

