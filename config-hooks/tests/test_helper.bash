# Shared setup for the bats tests in this cut. Isolates HOME per test so the hooks
# (which write under $HOME:.argus state, git hooks, session stubs) never touch the
# real filesystem or the real vaults.

setup_fake_home() {
  FAKE_HOME="$(mktemp -d)"
  export HOME="$FAKE_HOME"
 # board-style retries must not wait out a backoff in tests.
  export BOARD_RETRY_DELAY=0
}

# assert_fake_home: refuses (status 1, a line on stderr) unless HOME is the throwaway
# directory setup_fake_home made, under the temp root. Call it before any write under
# $HOME/.argus, so a helper run outside Bats cannot touch a real home.
assert_fake_home() {
  local tmp_root="${TMPDIR:-/tmp}"
  tmp_root="${tmp_root%/}"
  if [[ -z "${FAKE_HOME:-}" || "${HOME:-}" != "$FAKE_HOME" || "$FAKE_HOME" != "$tmp_root"/* ]]; then
    echo "refusing: HOME (${HOME:-unset}) is not a setup_fake_home directory under $tmp_root" >&2
    return 1
  fi
}

# teardown_fake_home: removes the fake home. A detached writer can still be adding files
# under it (git's auto gc in a bare remote), so it retries before giving up.
teardown_fake_home() {
  [[ -n "${FAKE_HOME:-}" && -d "$FAKE_HOME" ]] || return 0
  local attempts=0
  while ((attempts < 10)); do
    rm -rf "$FAKE_HOME" 2>/dev/null && [[ ! -e "$FAKE_HOME" ]] && return 0
    attempts=$((attempts + 1))
    sleep 0.2
  done
  rm -rf "$FAKE_HOME"
}

repo_root() {
  cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd
}

# forbid_network_tools: puts a stub ssh and gh first on PATH. A call is logged to
# $HOME/netguard-calls.txt and fails with 97; the scripts under test swallow errors, so
# assert_no_network_calls (call it in teardown) is what turns a call into a red test.
forbid_network_tools() {
  mkdir -p "$HOME/netguard"
  local tool
  for tool in ssh gh; do
    cat >"$HOME/netguard/$tool" <<SH
#!/usr/bin/env bash
echo "$tool \$*" >>"$HOME/netguard-calls.txt"
echo "network guard: a test reached the real $tool: \$*" >&2
exit 97
SH
    chmod +x "$HOME/netguard/$tool"
  done
  export PATH="$HOME/netguard:$PATH"
}

assert_no_network_calls() {
  [ ! -s "$HOME/netguard-calls.txt" ] || { cat "$HOME/netguard-calls.txt" >&2; return 1; }
}
