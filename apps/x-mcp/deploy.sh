#!/usr/bin/env bash
# Deploy the read-only X MCP server to ~/.argus/x-mcp/ on the deploy host.
#
# Deploy host only: the script refuses on any other host, and requires
# X_MCP_DEPLOY_HOST to name that host. Other machines run no copy of the server;
# they launch the deploy host's over SSH (see README.md).
#
# Builds from this checkout rather than a published release, which is fine for a
# single-machine, local stdio MCP server.
#
# The runtime env file is rendered from Bitwarden Secrets Manager (x-mcp#10, the secrets
# standard in argus-config docs/instructions/secrets.md): scripts/render-runtime-env.sh
# reads the keys .env.example names through argus-config's render-env.sh (the deploy copy at
# ~/repos/argus-config, or RENDER_ENV), with the host's token (BWS_ACCESS_TOKEN or
# ~/.bws_token; BWS_PROJECT_ID if the account reads more than one project). A missing or
# empty key stops the deploy and leaves the old file as it was. There is no automated login
# to hold a password for — X's onboarding API refuses to advance a scripted sign-in, so the
# session is imported from a real browser instead (`cli import-cookies`). The account's
# password stays in the vault, where only a human reads it.
set -euo pipefail

bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/require-deploy-host.sh"

# A manual deploy ships only what the deploy branch holds (argus-config#519, #600).
bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/require-deploy-checkout.sh"

export PATH="${HOME}/.local/share/fnm/aliases/default/bin:${PATH}"

RUNTIME_DIR="${HOME}/.argus/x-mcp"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

step()  { echo; echo "▶ $*"; }
ok()    { echo "  ✓ $*"; }
fail()  { echo; echo "✗ $*" >&2; exit 1; }

command -v rsync &>/dev/null || fail "rsync not found"
command -v pnpm &>/dev/null  || fail "pnpm not found"

step "[1/6] Building"
cd "$SRC_DIR"
pnpm run build
ok "dist/ built"

step "[2/6] Writing ${RUNTIME_DIR}/.env"
mkdir -p "${RUNTIME_DIR}/auth"
chmod 700 "${RUNTIME_DIR}/auth"
bash "${SRC_DIR}/scripts/render-runtime-env.sh" "${RUNTIME_DIR}"
ok ".env rendered from BWS (chmod 600), auth dir created (chmod 700)"

step "[3/6] Installing launch script + syncing dist/"
mkdir -p "${HOME}/.argus/hooks"
# ~/.argus/hooks is a symlink to argus-config/hooks on any machine set up by
# install-hstb.sh (argus-config#178), which makes source and destination the
# same file — `cp` then refuses and takes the script down under `set -e`.
# Only copy when they genuinely differ.
#
# The chmod sits inside the guard for the same reason: on a symlinked setup it
# resolves onto argus-config's own tracked file and rewrites its committed mode,
# leaving that repo permanently dirty after every deploy (argus-config#272).
# A genuine copy still needs it, because `cp` onto an existing destination keeps
# that destination's mode rather than the source's.
# The config repo is being renamed argus-config -> config: look under the new name first.
launch_src="${SRC_DIR}/../config/hooks/x-mcp-launch.sh"
[[ -f "$launch_src" ]] || launch_src="${SRC_DIR}/../argus-config/hooks/x-mcp-launch.sh"
[[ -f "$launch_src" ]] || launch_src="${HOME}/repos/config/hooks/x-mcp-launch.sh"
[[ -f "$launch_src" ]] || launch_src="${HOME}/repos/argus-config/hooks/x-mcp-launch.sh"
[[ -f "$launch_src" ]] || fail "x-mcp-launch.sh not found — is the config repo (argus-config until it is renamed) checked out?"
launch_dest="${HOME}/.argus/hooks/x-mcp-launch.sh"
if [[ "$(readlink -f "$launch_src")" != "$(readlink -f "$launch_dest")" ]]; then
  cp "$launch_src" "$launch_dest"
  chmod +x "$launch_dest"
fi

rsync -a --delete "${SRC_DIR}/dist/" "${RUNTIME_DIR}/dist/"
ok "launch script installed, dist/ synced"

step "[4/6] Installing runtime dependencies"
cat > "${RUNTIME_DIR}/package.json" << 'EOF'
{
  "name": "x-mcp-runtime",
  "version": "1.0.0",
  "private": true,
  "type": "commonjs",
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.12.0",
    "commander": "^12.1.0",
    "dotenv": "^16.4.5",
    "playwright": "^1.44.0",
    "playwright-extra": "^4.3.6",
    "puppeteer-extra-plugin-stealth": "^2.11.2",
    "zod": "^3.25.36"
  }
}
EOF
pnpm install --prefix "${RUNTIME_DIR}" --silent
ok "runtime node_modules installed"

step "[5/6] Ensuring the Chromium build Playwright expects is present"
# No-op when the right revision is already in ~/.cache/ms-playwright.
PLAYWRIGHT_SKIP_BROWSER_GC=1 pnpm --dir "${RUNTIME_DIR}" exec playwright install chromium
ok "chromium available"

step "[6/6] Linking the x-daily-pull units to the runtime directory and reloading systemd"
# SRC_DIR is the CI job's per-job workspace when the deploy runs from CI, and that folder is
# removed when the job ends. The units are copied into the runtime directory first, so the links
# point at files that outlast the job. link-units.sh repoints any unit or enable link still
# pointing into a retired checkout, reloads the user manager and restarts the timer if it is
# enabled. check-unit-links.sh fails the deploy on any mismatch or runner-workspace link.
mkdir -p "${RUNTIME_DIR}/systemd"
rsync -a --delete "${SRC_DIR}/systemd/" "${RUNTIME_DIR}/systemd/"
bash "${SRC_DIR}/scripts/link-units.sh" "${RUNTIME_DIR}/systemd" "${HOME}/.config/systemd/user"
ok "x-daily-pull units linked and systemd reloaded"

echo
echo "✓ x-mcp deployed."
echo
if [[ -f "${RUNTIME_DIR}/auth/twitter.json" ]]; then
  echo "  A session is already installed. Check it still works:"
  echo "    node ${RUNTIME_DIR}/dist/cli.js check"
else
  echo "  No session installed yet. This host has no T3 browser profile, so copy"
  echo "  the session from the machine where it was signed in (README.md, \"Installing"
  echo "  a session\"), or:"
  echo "    node ${RUNTIME_DIR}/dist/cli.js import-cookies --help"
fi
echo
echo "  Other machines reach this server over ssh; register them there (README.md,"
echo "  \"Using it from another machine\") and restart Claude Code."
