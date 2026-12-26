# The reconciler deliberately does not commit when a run changed nothing: a commit per run
# would be repository noise. Before that, it still wrote the marker, because lastRunAt
# advanced every run, so a quiet run left exactly one dirty file behind. The hook's
# `git add -A` then committed it, and a failed or refused reconciler commit can still
# leave it dirty alone. Every generated file is now skipped, which covers the marker too.
# The fixtures' lastRunAt content is opaque bytes: any marker-only change will do.

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  HOOK="$REPO_ROOT/hooks/kb-auto-commit.sh"
  VAULT="$HOME/vault-a"
  mkdir -p "$VAULT/.claude/mcp-memory"
  git -C "$VAULT" init -q -b main
  git -C "$VAULT" config user.email "t@example.com"
  git -C "$VAULT" config user.name "T"
  echo '{"lastRunAt":"2026-09-12T06:00:00.000Z"}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  echo "body" > "$VAULT/note.md"
  git -C "$VAULT" add -A
  git -C "$VAULT" commit -q -m "base"
  BASE_COUNT="$(git -C "$VAULT" rev-list --count HEAD)"
}

teardown() { teardown_fake_home; }

commits_now() { git -C "$VAULT" rev-list --count HEAD; }

@test "makes no commit when the only dirty files are the reconciler marker, generated index files, or (flat layout) root MEMORY.md" {
  marker="$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  echo '{"lastRunAt":"2026-09-12T06:20:00.000Z"}' > "$marker"

  run bash "$HOOK"
  [ "$status" -eq 0 ] || { echo "case: reconciler marker" >&2; return 1; }
  [ "$(commits_now)" -eq "$BASE_COUNT" ] || { echo "case: reconciler marker" >&2; return 1; }
 # Left dirty on purpose: the reconciler commits its own marker.
  [ -n "$(git -C "$VAULT" status --porcelain)" ] || { echo "case: reconciler marker left dirty" >&2; return 1; }
  git -C "$VAULT" checkout -- .claude/mcp-memory/context-reconcile-state.json

  mkdir -p "$VAULT/02.MEMORY"
  echo "- [A](a.md)" > "$VAULT/02.MEMORY/_index-a.md"

  run bash "$HOOK"
  [ "$status" -eq 0 ] || { echo "case: generated files" >&2; return 1; }
  [ "$(commits_now)" -eq "$BASE_COUNT" ] || { echo "case: generated files" >&2; return 1; }
  rm -rf "$VAULT/02.MEMORY"

  mkdir -p "$VAULT/MEMORY" "$VAULT/TOPICS"
  echo "m" > "$VAULT/MEMORY/a.md"
  echo "- [Homelab](TOPICS/host-notes.md)" > "$VAULT/MEMORY.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "flat base"
  local before ; before="$(commits_now)"
  echo "- [Homelab](TOPICS/host-notes.md) - hook" > "$VAULT/MEMORY.md"

  run bash "$HOOK"
  [ "$status" -eq 0 ] || { echo "case: flat root MEMORY.md" >&2; return 1; }
  [ "$(commits_now)" -eq "$before" ] || { echo "case: flat root MEMORY.md" >&2; return 1; }
}

# Generated files are origin-wins in kb-sync, so a local
# regeneration committed here is content-free and only forks main.
@test "commits real content and leaves generated files dirty" {
  mkdir -p "$VAULT/02.MEMORY" "$VAULT/.consolidation"
  echo "- [A](a.md)" > "$VAULT/02.MEMORY/_index-a.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "add index"
  local before ; before="$(commits_now)"
  echo '{"lastRunAt":"2026-09-12T06:20:00.000Z"}' > "$VAULT/.claude/mcp-memory/context-reconcile-state.json"
  printf -- '- [B](b.md)\n- [A](a.md)\n' > "$VAULT/02.MEMORY/_index-a.md"
  echo "{}" > "$VAULT/.consolidation/manifest.json"
  echo "edited" >> "$VAULT/note.md"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((before + 1))" ]
  [ "$(git -C "$VAULT" show --name-only --format= HEAD)" = "note.md" ]
  [ "$(git -C "$VAULT" status --porcelain | sort)" = "$(printf ' M .claude/mcp-memory/context-reconcile-state.json\n M 02.MEMORY/_index-a.md\n?? .consolidation/' | sort)" ]
}

# Flat memory layout: root MEMORY.md is regenerated, so a flat
# vault treats it as generated. TOPICS/ hubs are NOT: their summaries are
# hand-written, and origin-wins would discard an owner's edit.
@test "flat layout: root MEMORY.md is generated; hub edits and memories are committed" {
  mkdir -p "$VAULT/MEMORY" "$VAULT/TOPICS"
  echo "- [A](MEMORY/a.md)" > "$VAULT/TOPICS/host-notes.md"
  echo "- [Homelab](TOPICS/host-notes.md)" > "$VAULT/MEMORY.md"
  echo "memory" > "$VAULT/MEMORY/a.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "flat base"
  local before ; before="$(commits_now)"
  printf -- '- [B](MEMORY/b.md)\n- [A](MEMORY/a.md)\n' > "$VAULT/TOPICS/host-notes.md"
  echo "- [Homelab](TOPICS/host-notes.md) - hook" > "$VAULT/MEMORY.md"
  echo "edited" >> "$VAULT/MEMORY/a.md"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((before + 1))" ]
  [ "$(git -C "$VAULT" show --name-only --format= HEAD | sort)" = "$(printf 'MEMORY/a.md\nTOPICS/host-notes.md' | sort)" ]
  [ "$(git -C "$VAULT" status --porcelain)" = " M MEMORY.md" ]
}

@test "legacy layout: root MEMORY.md and TOPICS/ are ordinary content, committed as before" {
  echo "- [A](02.MEMORY/_index-a.md)" > "$VAULT/MEMORY.md"
  mkdir -p "$VAULT/TOPICS" && echo "hub" > "$VAULT/TOPICS/x.md"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((BASE_COUNT + 1))" ]
  [ "$(git -C "$VAULT" show --name-only --format= HEAD | sort)" = "$(printf 'MEMORY.md\nTOPICS/x.md')" ]
}

@test "commits an untracked file that happens to sit beside the marker" {
 # The skip is keyed on the marker path specifically, not on its directory —
 # anything else under.claude/mcp-memory/ is real content.
  echo "{}" > "$VAULT/.claude/mcp-memory/session-index-state.json"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((BASE_COUNT + 1))" ]
}

@test "is silent and exits 0 on a clean vault" {
  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$BASE_COUNT" ]
}

# Syncthing delivers file content independently of git, so a
# device that has not pulled can land its stale copy over a newer one. That
# reads as a deliberate edit, and `git add -A` committed it — reverting merged
# work on main under a `chore` message. Reproduces the real shape.

@test "refuses a file whose content matches an earlier commit of itself" {
 # v1 committed, then v2 committed — as a merged PR would land.
  echo "v2 content" > "$VAULT/note.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "update note to v2"
  local after_v2 ; after_v2="$(commits_now)"

 # Syncthing delivers the stale v1 back over it.
  echo "body" > "$VAULT/note.md"

  run bash "$HOOK"
  [ "$status" -ne 0 ]
  [[ "$output" == *"REFUSING note.md"* ]]
 # No commit, and the working tree still holds the stale copy for a human.
  [ "$(commits_now)" -eq "$after_v2" ]
  [ "$(cat "$VAULT/note.md")" = "body" ]
 # HEAD still has v2 — the merged content was not reverted.
  [ "$(git -C "$VAULT" show HEAD:note.md)" = "v2 content" ]
}

@test "the mixed-edit shape is caught too, not just pure deletions" {
 # A file with 2 added and 3 removed lines, so a
 # deletion-shaped heuristic would miss it.
  printf 'row old\nkeep\n' > "$VAULT/table.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "add table"
  printf 'row new\nkeep\nextra\n' > "$VAULT/table.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "rewrite table"
  local after ; after="$(commits_now)"

  printf 'row old\nkeep\n' > "$VAULT/table.md"   # stale copy returns

  run bash "$HOOK"
  [ "$status" -ne 0 ]
  [[ "$output" == *"REFUSING table.md"* ]]
  [ "$(commits_now)" -eq "$after" ]
}

@test "commits the rest of the session's drift while skipping the regressed file" {
  echo "v2 content" > "$VAULT/note.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "update note to v2"
  local after ; after="$(commits_now)"

  echo "body" > "$VAULT/note.md"          # stale replica
  echo "a real session log" > "$VAULT/session.md"   # genuine new drift

  run bash "$HOOK"
  [[ "$output" == *"REFUSING note.md"* ]]
 # The commit still happened, carrying the legitimate file.
  [ "$(commits_now)" -eq "$((after + 1))" ]
  git -C "$VAULT" show --stat --format="" HEAD | grep -q "session.md"
 # And it did NOT carry the regressed one.
  run git -C "$VAULT" show --stat --format="" HEAD
  [[ "$output" != *"note.md"* ]]
}

@test "an ordinary forward edit is committed as before" {
  echo "genuinely new content nobody has had" > "$VAULT/note.md"
  local before ; before="$(commits_now)"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((before + 1))" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "a brand-new file is never treated as a regression" {
  echo "first version of a new file" > "$VAULT/brand-new.md"
  local before ; before="$(commits_now)"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(commits_now)" -eq "$((before + 1))" ]
}

@test "refuses a stale CRLF copy of a file committed before eol=lf" {
 # A file committed with CRLF before `* text=auto eol=lf` existed. The filtered
 # hash normalises the stale copy to LF, so it never matched the CRLF blob the
 # file already had and the regression went through as a forward edit.
  printf 'row old\r\nkeep\r\n' > "$VAULT/clip.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "clipping committed with CRLF"
  echo '* text=auto eol=lf' > "$VAULT/.gitattributes"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "normalise line endings from now on"
  printf 'row new\nkeep\n' > "$VAULT/clip.md"
  git -C "$VAULT" add -A && git -C "$VAULT" commit -q -m "rewrite clipping"
  local after ; after="$(commits_now)"

  printf 'row old\r\nkeep\r\n' > "$VAULT/clip.md"   # Syncthing returns the stale bytes

  run bash "$HOOK"
  [ "$status" -ne 0 ]
  [[ "$output" == *"REFUSING clip.md"* ]]
  [ "$(commits_now)" -eq "$after" ]
  [ "$(git -C "$VAULT" show HEAD:clip.md)" = "$(printf 'row new\nkeep\n')" ]
}
