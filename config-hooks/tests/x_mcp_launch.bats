load test_helper.bash

# x-mcp is a ~130 MB node process per Claude session, and slot
# workers and the orchestrator never use X tools. The launcher starts the server
# only when a session opts in; otherwise it exits before node is touched.

setup() {
  REPO_ROOT="$(repo_root)"
  setup_fake_home
  mkdir -p "$HOME/.argus/x-mcp/dist" "$HOME/stub-bin"
  echo "X_COOKIE=fake" > "$HOME/.argus/x-mcp/.env"
  echo "// fake" > "$HOME/.argus/x-mcp/dist/mcp.js"
 # No fnm alias exists under the fake HOME, so the launcher falls back to PATH.
  printf '#!/usr/bin/env bash\necho "NODE-RAN $*"\n' > "$HOME/stub-bin/node"
  chmod +x "$HOME/stub-bin/node"
  export PATH="$HOME/stub-bin:$PATH"
  unset ARGUS_X_MCP
}

teardown() {
  teardown_fake_home
}

@test "x-mcp launcher does not start node when the session has not opted in" {
  run bash "$REPO_ROOT/hooks/x-mcp-launch.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"not started"* ]]
  [[ "$output" != *"NODE-RAN"* ]]
}

@test "x-mcp launcher starts node when ARGUS_X_MCP=1" {
  ARGUS_X_MCP=1 run bash "$REPO_ROOT/hooks/x-mcp-launch.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"NODE-RAN $HOME/.argus/x-mcp/dist/mcp.js"* ]]
}

@test "x-mcp launcher starts node when the host flag file exists" {
  touch "$HOME/.argus/x-mcp/enabled"
  run bash "$REPO_ROOT/hooks/x-mcp-launch.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"NODE-RAN"* ]]
}

@test "ARGUS_X_MCP set to anything but 1 does not opt in" {
  ARGUS_X_MCP=0 run bash "$REPO_ROOT/hooks/x-mcp-launch.sh"
  [ "$status" -eq 0 ]
  [[ "$output" != *"NODE-RAN"* ]]
}

@test "an opted-in session still fails loudly when the credentials file is missing" {
  rm "$HOME/.argus/x-mcp/.env"
  ARGUS_X_MCP=1 run bash "$REPO_ROOT/hooks/x-mcp-launch.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"not found"* ]]
}
