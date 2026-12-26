load test_helper.bash

# The hook's entire contract is that it can never fail session start. Every one
# of these is a way the real machine can differ from the happy path, and each
# must exit 0 and print nothing.

setup() {
  REPO_ROOT="$(repo_root)"
  HOOK="$REPO_ROOT/hooks/memory-reconcile.sh"
  STUB_BIN="$(mktemp -d)"
  export PATH="$STUB_BIN:$PATH"
}

teardown() {
  rm -rf "$STUB_BIN"
}

# A systemctl that records how it was called, so the arguments are asserted
# rather than assumed.
stub_systemctl() {
  local exit_code="${1:-0}"
  cat > "$STUB_BIN/systemctl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$STUB_BIN/calls"
exit $exit_code
EOF
  chmod +x "$STUB_BIN/systemctl"
}

@test "starts the unit without blocking, and says nothing" {
  stub_systemctl 0
  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
  run cat "$STUB_BIN/calls"
  [[ "$output" == *"--user start"* ]]
  [[ "$output" == *"--no-block"* ]]
  [[ "$output" == *"memory-reconcile.service"* ]]
}

@test "exits 0 when systemctl is absent entirely" {
 # A PATH with no systemctl at all — the shape a non-interactive hook context
 # can genuinely have. bash is invoked by absolute path because stripping PATH
 # this far hides the interpreter too, which would test the harness, not the hook.
  run env PATH="$STUB_BIN" /usr/bin/env -i PATH="$STUB_BIN" /bin/bash "$HOOK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "exits 0 and stays silent when the unit is missing or masked" {
  stub_systemctl 5
  run bash "$HOOK"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "never runs the reconciler itself — no node, no git" {
 # The indirection is deliberate: a hook doing git work can be killed at its 10s timeout. If this hook ever grows
 # an inline run, it becomes killable by the hook timeout again.
 # Comments explain WHY there is no inline run and legitimately mention both
 # words, so strip comments and blank lines before matching.
  run bash -c "grep -vE '^[[:space:]]*(#|\\\$)' '$HOOK' | grep -cE '(^|[^-[:alnum:]])(node|git)([^-[:alnum:]]|\\\$)' || true"
  [ "$output" -eq 0 ]
}
