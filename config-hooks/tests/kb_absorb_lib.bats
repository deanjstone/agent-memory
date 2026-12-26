# hooks/kb-absorb-lib.sh is the one definition of "absorb synced files before
# fast-forwarding". Syncthing delivers another machine's published
# files into the live vault ahead of git; git refuses to fast-forward over them
# even when the bytes are identical. The library stages exactly the incoming
# paths whose working-tree state already equals the target ref, so the merge
# can take them. Anything that differs stays unstaged and still blocks.
#
# These tests are the semantics every consumer inherits: filing-agent-run.sh,
# kb-sync.sh, kb-commit-lib.sh, remote-host's kb-git-sync and the WSL2
# reconciler's reveal (through the CLI form).

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  LIB="$REPO_ROOT/hooks/kb-absorb-lib.sh"
  setup_fake_home
  export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
  export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

  REMOTE="$HOME/remote.git"
  VAULT="$HOME/vault"
  OTHER="$HOME/other"
  git init -q --bare -b main "$REMOTE"
  git clone -q "$REMOTE" "$VAULT" 2>/dev/null
  echo "one" >"$VAULT/note.md"
  echo "doomed" >"$VAULT/moved.md"
  echo "mine" >"$VAULT/local-edit.md"
  mkdir -p "$VAULT/Café"
  echo "accent" >"$VAULT/Café/notes — draft.md"
  git -C "$VAULT" add -A
  git -C "$VAULT" commit -q -m base
  git -C "$VAULT" push -q origin main

  git clone -q "$REMOTE" "$OTHER" 2>/dev/null
}

teardown() { teardown_fake_home; }

publish() {
  git -C "$OTHER" add -A
  git -C "$OTHER" commit -q -m "published elsewhere"
  git -C "$OTHER" push -q origin main
  git -C "$VAULT" fetch -q origin
}

in_lib() {
  bash -c '. "$1"; shift; "$@"' _ "$LIB" "$@"
}

@test "a changed file already holding origin's bytes is staged, and the merge then fast-forwards" {
  echo "two" >"$OTHER/note.md"
  publish
  echo "two" >"$VAULT/note.md"

  run git -C "$VAULT" merge --ff-only origin/main
  [ "$status" -ne 0 ]

  run in_lib kb_absorb_incoming "$VAULT" origin/main
  [ "$status" -eq 0 ]
  run git -C "$VAULT" merge --ff-only --quiet origin/main
  [ "$status" -eq 0 ]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$VAULT" rev-parse origin/main)" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "a new untracked file holding origin's bytes is staged" {
  echo "fresh" >"$OTHER/new.md"
  publish
  echo "fresh" >"$VAULT/new.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  run git -C "$VAULT" merge --ff-only --quiet origin/main
  [ "$status" -eq 0 ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "a file that differs from origin stays unstaged and still blocks the merge" {
  echo "two" >"$OTHER/note.md"
  publish
  echo "a local edit" >"$VAULT/note.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  [ -z "$(git -C "$VAULT" diff --cached --name-only)" ]
  run git -C "$VAULT" merge --ff-only --quiet origin/main
  [ "$status" -ne 0 ]
  [[ "$output" == *"note.md"* ]]
  [ "$(cat "$VAULT/note.md")" = "a local edit" ]
}

@test "only the matching paths are staged when matching and differing files arrive together" {
  echo "two" >"$OTHER/note.md"
  echo "fresh" >"$OTHER/new.md"
  publish
  echo "two" >"$VAULT/note.md"
  echo "not fresh" >"$VAULT/new.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  [ "$(git -C "$VAULT" diff --cached --name-only)" = "note.md" ]
}

@test "paths with non-ASCII characters are matched, not skipped as quoted names" {
  echo "changed accent" >"$OTHER/Café/notes — draft.md"
  publish
  echo "changed accent" >"$VAULT/Café/notes — draft.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  run git -C "$VAULT" merge --ff-only --quiet origin/main
  [ "$status" -eq 0 ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "a deletion Syncthing already applied is staged when origin deleted the path too" {
  git -C "$OTHER" rm -q moved.md
  publish
  rm "$VAULT/moved.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  run git -C "$VAULT" merge --ff-only --quiet origin/main
  [ "$status" -eq 0 ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "a path origin kept but the vault deleted is left alone" {
  echo "two" >"$OTHER/note.md"
  publish
  rm "$VAULT/note.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  [ -z "$(git -C "$VAULT" diff --cached --name-only)" ]
}

@test "a CRLF copy committed before eol=lf matches origin's blob raw" {
 # a mode-only upstream change touched clippings committed with CRLF
 # before `* text=auto eol=lf`. Their bytes equal the blob; the filtered hash
 # normalises CRLF to LF and never matched.
  printf 'line one\r\nline two\r\n' >"$OTHER/clip.md"
  git -C "$OTHER" add clip.md
  git -C "$OTHER" commit -q -m "clipping with CRLF"
  echo '* text=auto eol=lf' >"$OTHER/.gitattributes"
  git -C "$OTHER" add .gitattributes
  git -C "$OTHER" commit -q -m "normalise line endings from now on"
  git -C "$OTHER" push -q origin main
  git -C "$VAULT" pull -q --ff-only origin main
  chmod 755 "$OTHER/clip.md"
  git -C "$OTHER" commit -q -am "set the exec bit"
  git -C "$OTHER" push -q origin main
  git -C "$VAULT" fetch -q origin
  chmod 755 "$VAULT/clip.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  run git -C "$VAULT" merge --ff-only --quiet origin/main
  [ "$status" -eq 0 ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "a CRLF copy delivered for an LF blob matches filtered" {
  echo '* text=auto eol=lf' >"$OTHER/.gitattributes"
  printf 'a\nb\n' >"$OTHER/lf.md"
  publish
  git -C "$VAULT" pull -q --ff-only origin main
  printf 'a\nb\nc\n' >"$OTHER/lf.md"
  publish
  printf 'a\r\nb\r\nc\r\n' >"$VAULT/lf.md"

  in_lib kb_absorb_incoming "$VAULT" origin/main
  [ "$(git -C "$VAULT" diff --cached --name-only)" = "lf.md" ]
}

@test "a handler claims a path and the default match is skipped for it" {
  echo "two" >"$OTHER/note.md"
  echo "fresh" >"$OTHER/new.md"
  publish
  echo "two" >"$VAULT/note.md"
  echo "fresh" >"$VAULT/new.md"

  run bash -c '
    . "$1"
    claim_note() { [ "$2" = "note.md" ] && { echo "claimed $2"; return 0; }; return 1; }
    kb_absorb_incoming "$2" origin/main claim_note
    git -C "$2" diff --cached --name-only
  ' _ "$LIB" "$VAULT"
  [ "$status" -eq 0 ]
  [[ "$output" == *"claimed note.md"* ]]
  [[ "$output" == *"new.md"* ]]
  [[ "$output" != *$'\nnote.md'* ]]
}

@test "the ref defaults to origin/main" {
  echo "two" >"$OTHER/note.md"
  publish
  echo "two" >"$VAULT/note.md"

  in_lib kb_absorb_incoming "$VAULT"
  [ "$(git -C "$VAULT" diff --cached --name-only)" = "note.md" ]
}

@test "kb_blob_matches_ref is true for a matching file and false for a differing or absent one" {
  echo "two" >"$OTHER/note.md"
  publish
  echo "two" >"$VAULT/note.md"

  run in_lib kb_blob_matches_ref "$VAULT" note.md origin/main
  [ "$status" -eq 0 ]
  echo "different" >"$VAULT/note.md"
  run in_lib kb_blob_matches_ref "$VAULT" note.md origin/main
  [ "$status" -ne 0 ]
  run in_lib kb_blob_matches_ref "$VAULT" no-such-file.md origin/main
  [ "$status" -ne 0 ]
}

@test "kb_staged_matching_ref lists staged paths whose staged state is origin's" {
  echo "two" >"$OTHER/note.md"
  git -C "$OTHER" rm -q moved.md
  publish
  echo "two" >"$VAULT/note.md"
  git -C "$VAULT" rm -q moved.md
  echo "own change" >"$VAULT/local-edit.md"
  git -C "$VAULT" add -A

  run in_lib kb_staged_matching_ref "$VAULT" origin/main
  [ "$status" -eq 0 ]
  [[ "$output" == *"note.md"* ]]
  [[ "$output" == *"moved.md"* ]]
  [[ "$output" != *"local-edit.md"* ]]
}

@test "kb_staged_matching_ref prints nothing when the ref does not exist yet" {
  echo "own change" >"$VAULT/local-edit.md"
  git -C "$VAULT" add -A

  run in_lib kb_staged_matching_ref "$VAULT" origin/nonexistent
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "run directly, the library absorbs the vault it is given (the form non-shell callers use)" {
  echo "two" >"$OTHER/note.md"
  publish
  echo "two" >"$VAULT/note.md"

  run bash "$LIB" absorb "$VAULT" origin/main
  [ "$status" -eq 0 ]
  [ "$(git -C "$VAULT" diff --cached --name-only)" = "note.md" ]
}

@test "run directly with an unknown command or no vault, it fails with usage" {
  run bash "$LIB" frobnicate "$VAULT"
  [ "$status" -eq 2 ]
  [[ "$output" == *"usage"* ]]
  run bash "$LIB" absorb
  [ "$status" -eq 2 ]
}
