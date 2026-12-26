# Syncthing delivers another machine's published work into the live vault ahead of git.
# If a SessionEnd hook commits those copies, main forks from origin/main and kb-sync's
# ff-only merge fails. The reconciler absorbs such copies before its pull; the other
# writers to the same checkout need the same protection.

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  HOOK="$REPO_ROOT/hooks/kb-auto-commit.sh"
  SYNC="$REPO_ROOT/hooks/kb-sync.sh"
  REMOTE="$HOME/remote.git"
  VAULT="$HOME/vault-a"
  OTHER="$HOME/other"

  git init -q --bare -b main "$REMOTE"
  git clone -q "$REMOTE" "$VAULT" 2>/dev/null
  for repo in "$VAULT"; do
    git -C "$repo" config user.email "t@example.com"
    git -C "$repo" config user.name "T"
  done
  echo "body" > "$VAULT/note.md"
  echo "doomed" > "$VAULT/moved.md"
  git -C "$VAULT" add -A
  git -C "$VAULT" commit -q -m "base"
  git -C "$VAULT" push -q origin main

 # Another machine publishes: an edit, a new file, and a move out of a folder.
  git clone -q "$REMOTE" "$OTHER"
  git -C "$OTHER" config user.email "t@example.com"
  git -C "$OTHER" config user.name "T"
  echo "edited elsewhere" > "$OTHER/note.md"
  echo "new elsewhere" > "$OTHER/staged.md"
  git -C "$OTHER" rm -q moved.md
  git -C "$OTHER" add -A
  git -C "$OTHER" commit -q -m "published elsewhere"
  git -C "$OTHER" push -q origin main
}

teardown() { teardown_fake_home; }

# What Syncthing does: the other machine's bytes land here, git does not move.
syncthing_delivers() {
  cp "$OTHER/note.md" "$VAULT/note.md"
  cp "$OTHER/staged.md" "$VAULT/staged.md"
  rm -f "$VAULT/moved.md"
}

@test "the hook does not commit files that already match origin/main, and kb-sync then leaves the vault on origin/main, not forked from it" {
 # The session's only "drift" is copies.
  git -C "$VAULT" fetch -q origin
  syncthing_delivers
  local before ; before="$(git -C "$VAULT" rev-list --count HEAD)"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ "$(git -C "$VAULT" rev-list --count HEAD)" -eq "$before" ]
  [[ "$output" == *"already on origin/main"* ]]

  run bash "$SYNC"
  [ "$status" -eq 0 ] || { echo "case: kb-sync after the hook" >&2; return 1; }
  [[ "$output" == *"[vault-a] up to date"* ]] || { echo "case: kb-sync after the hook" >&2; return 1; }
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$VAULT" rev-parse origin/main)" ] || { echo "case: kb-sync after the hook" >&2; return 1; }
  [ -z "$(git -C "$VAULT" status --porcelain)" ] || { echo "case: kb-sync after the hook" >&2; return 1; }
  [ "$(cat "$VAULT/note.md")" = "edited elsewhere" ] || { echo "case: kb-sync after the hook" >&2; return 1; }
}

@test "the hook still commits genuine drift beside published copies" {
  git -C "$VAULT" fetch -q origin
  syncthing_delivers
  echo "a real session log" > "$VAULT/session.md"

  run bash "$HOOK"
  [ "$status" -eq 0 ]
  run git -C "$VAULT" show --name-only --format= HEAD
  [ "$output" = "session.md" ]
}

@test "kb-sync absorbs delivered copies that would block its fast-forward" {
 # No prior fetch: the hook cannot know these are published, so this is the
 # case where kb-sync alone has to cope with them.
  syncthing_delivers

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"[vault-a] up to date"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$VAULT" rev-parse origin/main)" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}

@test "kb-sync absorbs a CRLF file committed before eol=lf whose mode changed upstream" {
 # a mode-only upstream change touched 66 clippings committed with
 # CRLF before `* text=auto eol=lf` existed. Their bytes equal the upstream
 # blob, but the filtered hash normalises CRLF to LF and never matched it.
  git -C "$OTHER" pull -q
  printf 'line one\r\nline two\r\n' > "$OTHER/clip.md"
  chmod 755 "$OTHER/clip.md"
  git -C "$OTHER" add clip.md
  git -C "$OTHER" commit -q -m "clipping committed with CRLF and an exec bit"
  echo '* text=auto eol=lf' > "$OTHER/.gitattributes"
  git -C "$OTHER" add .gitattributes
  git -C "$OTHER" commit -q -m "normalise line endings from now on"
  git -C "$OTHER" push -q origin main
  git -C "$VAULT" pull -q --ff-only origin main

  chmod 644 "$OTHER/clip.md"
  git -C "$OTHER" commit -q -am "clear the exec bit"
  git -C "$OTHER" push -q origin main
  chmod 644 "$VAULT/clip.md"   # Syncthing: bytes and mode now equal origin's

  run bash "$SYNC"
  [ "$status" -eq 0 ]
  [[ "$output" != *"not fast-forward"* ]]
  [ "$(git -C "$VAULT" rev-parse HEAD)" = "$(git -C "$VAULT" rev-parse origin/main)" ]
  [ -z "$(git -C "$VAULT" status --porcelain)" ]
}
