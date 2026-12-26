#!/usr/bin/env bats
# Tests that deploy.sh refuses before any build, sync or restart when required host config
# is missing or invalid, and proceeds when valid host config is present (agent-memory#6).
# Run: bats test-deploy-host-config.bats

bats_require_minimum_version 1.5.0

REPO_ROOT="$BATS_TEST_DIRNAME"

setup() {
    STUB_BIN="$BATS_TEST_TMPDIR/bin"
    CALLS="$BATS_TEST_TMPDIR/calls.log"
    FAKE_HOME="$BATS_TEST_TMPDIR/home"
    mkdir -p "$STUB_BIN" "$FAKE_HOME"
    : > "$CALLS"
    export CALLS
    export HOME="$FAKE_HOME"
    export ARGUS_DEPLOY_LOCK_FILE="$BATS_TEST_TMPDIR/argus-deploy.lock"
    unset HOMELAB_HOST
    unset QUICK_CAPTURE_REQUIRE_HOST_CONFIG

    cat > "$STUB_BIN/ssh" <<'STUB'
#!/usr/bin/env bash
echo "ssh $*" >> "$CALLS"
echo "Host key verification failed." >&2
exit 255
STUB
    for tool in rsync npx pnpm systemctl; do
        printf '#!/usr/bin/env bash\necho "%s $*" >> "$CALLS"\n' "$tool" > "$STUB_BIN/$tool"
    done
    printf '#!/usr/bin/env bash\necho homelab\n' > "$STUB_BIN/hostname"
    chmod +x "$STUB_BIN"/*
    export PATH="$STUB_BIN:$PATH"

    make_fixture
    SCRIPT="$FIXTURE/deploy.sh"
    DEST="$FAKE_HOME/.argus/quick-capture"
}

git_q() { git -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false "$@"; }

make_fixture() {
    ORIGIN="$BATS_TEST_TMPDIR/origin.git"
    FIXTURE="$BATS_TEST_TMPDIR/checkout"
    git init -q --bare "$ORIGIN"
    git init -q -b main "$FIXTURE"
    cp "$REPO_ROOT/deploy.sh" "$FIXTURE/deploy.sh"
    cp "$REPO_ROOT/links.json" "$FIXTURE/links.json"
    mkdir -p "$FIXTURE/scripts" "$FIXTURE/server" "$FIXTURE/web/public/icons"
    cp "$REPO_ROOT/scripts/require-deploy-checkout.sh" "$FIXTURE/scripts/"
    if [[ -f "$REPO_ROOT/scripts/check-host-config.mjs" ]]; then
        cp "$REPO_ROOT/scripts/check-host-config.mjs" "$FIXTURE/scripts/"
    fi
    cp "$REPO_ROOT/web/public/icons/"*.png "$FIXTURE/web/public/icons/"
    touch "$FIXTURE/server/.gitkeep" "$FIXTURE/web/.gitkeep"
    git -C "$FIXTURE" add -A
    git_q -C "$FIXTURE" commit -q -m "feat: fixture"
    git -C "$FIXTURE" remote add origin "$ORIGIN"
    git -C "$FIXTURE" push -q origin main HEAD:refs/heads/deploy
}

write_valid_links() {
    local target="$1"
    cat > "$target" <<'JSON'
{
  "revision": 6,
  "domain": "acme.test",
  "cookieDomain": ".acme.test",
  "tailnetHost": "box.acme.invalid",
  "entries": [
    {
      "id": "memory",
      "name": "Memory MCP",
      "description": "Invented memory MCP",
      "bucket": "mcp",
      "status": "live",
      "host": "memory.acme.test",
      "path": "/mcp",
      "switcher": false,
      "routes": []
    },
    {
      "id": "notes",
      "name": "Notes",
      "description": "Invented notes app",
      "bucket": "internal",
      "status": "live",
      "host": "notes.acme.test",
      "path": "/",
      "switcher": true,
      "routes": []
    }
  ]
}
JSON
}

write_host_env() {
    mkdir -p "$DEST"
    cat > "$DEST/.env"
}

stopped_before_sync() {
    [ "$status" -ne 0 ]
    ! grep -q '^rsync ' "$CALLS"
    ! grep -q '^systemctl ' "$CALLS"
}

@test "stops before syncing when target .env is missing" {
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *".env"* ]]
}

@test "stops before syncing when CURATED_REPOS is missing or placeholder-only" {
    local links_file="$BATS_TEST_TMPDIR/host-links.json"
    write_valid_links "$links_file"

    write_host_env <<EOF
LINKS_JSON=$links_file
SUPABASE_SERVICE_ROLE_KEY=super-secret-do-not-print
EOF
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *"CURATED_REPOS"* ]]
    [[ "$output" != *"super-secret-do-not-print"* ]]

    write_host_env <<EOF
CURATED_REPOS=none
LINKS_JSON=$links_file
EOF
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *"CURATED_REPOS"* ]]

    write_host_env <<EOF
CURATED_REPOS=alpha,bad/repo
LINKS_JSON=$links_file
EOF
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *"CURATED_REPOS"* ]]
}

@test "stops before syncing when LINKS_JSON is missing, invalid, or still placeholder" {
    write_host_env <<EOF
CURATED_REPOS=alpha,beta
EOF
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *"LINKS_JSON"* ]]

    write_host_env <<EOF
CURATED_REPOS=alpha,beta
LINKS_JSON=$BATS_TEST_TMPDIR/does-not-exist.json
EOF
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *"LINKS_JSON"* ]]

    write_host_env <<EOF
CURATED_REPOS=alpha,beta
LINKS_JSON=$FIXTURE/links.json
EOF
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *"placeholder"* ]]
}

@test "stops before syncing when ICONS_DIR is set but missing required icons" {
    local links_file="$BATS_TEST_TMPDIR/host-links.json"
    local icons_dir="$BATS_TEST_TMPDIR/bad-icons"
    write_valid_links "$links_file"
    mkdir -p "$icons_dir"
    printf 'fake-png' > "$icons_dir/icon-192.png"

    write_host_env <<EOF
CURATED_REPOS=alpha,beta
LINKS_JSON=$links_file
ICONS_DIR=$icons_dir
EOF
    run bash "$SCRIPT"
    stopped_before_sync
    [[ "$output" == *"ICONS_DIR"* ]]
    [[ "$output" == *"icon-512.png"* ]]
}

@test "proceeds with build, sync and restart when host config is valid (default icons)" {
    local links_file="$BATS_TEST_TMPDIR/host-links.json"
    write_valid_links "$links_file"
    write_host_env <<EOF
# Host runtime config
CURATED_REPOS="alpha,beta"
LINKS_JSON=$links_file
SUPABASE_SERVICE_ROLE_KEY=super-secret-do-not-print
EOF
    run bash "$SCRIPT"
    [ "$status" -eq 0 ]
    [[ "$output" != *"super-secret-do-not-print"* ]]
    grep -q "^rsync .* $DEST/server/dist/\$" "$CALLS"
    grep -q "^rsync .* $DEST/web/dist/\$" "$CALLS"
    grep -q '^systemctl --user restart quick-capture$' "$CALLS"
}

@test "proceeds when host config includes a valid custom ICONS_DIR" {
    local links_file="$BATS_TEST_TMPDIR/host-links.json"
    local icons_dir="$BATS_TEST_TMPDIR/host-icons"
    write_valid_links "$links_file"
    mkdir -p "$icons_dir"
    for f in apple-touch-icon.png icon-192.png icon-512.png; do
        printf 'invented-png-%s' "$f" > "$icons_dir/$f"
    done
    write_host_env <<EOF
CURATED_REPOS=alpha,beta
LINKS_JSON=$links_file
ICONS_DIR=$icons_dir
EOF
    run bash "$SCRIPT"
    [ "$status" -eq 0 ]
    grep -q "^rsync .* $DEST/web/dist/\$" "$CALLS"
}

@test "allows placeholder deploy when QUICK_CAPTURE_REQUIRE_HOST_CONFIG=0" {
    QUICK_CAPTURE_REQUIRE_HOST_CONFIG=0 run bash "$SCRIPT"
    [ "$status" -eq 0 ]
    [[ "$output" == *"QUICK_CAPTURE_REQUIRE_HOST_CONFIG=0"* ]]
    grep -q "^rsync .* $DEST/web/dist/\$" "$CALLS"
}
