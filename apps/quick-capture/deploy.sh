#!/usr/bin/env bash
# Build quick-capture locally and deploy to homelab over SSH/Tailscale.
# The normal path is .github/workflows/deploy.yml, which runs this on the homelab runner when
# the owner approves a promotion (a push to the deploy branch). Run by hand it is break-glass:
# only from a checkout of origin/deploy, with the owner's live approval (docs/deploy-branch.md).
# Run from any machine with this repo checked out at deploy: bash deploy.sh
# HOMELAB_HOST overrides the ssh host (default: homelab), matching budget-api's deploy.sh.
# Run on homelab itself (hostname equals the host, or HOMELAB_HOST=local) it syncs
# locally: homelab has no known_hosts entry for itself, so `ssh homelab` from there
# fails with "Host key verification failed".
set -euo pipefail

# Non-interactive ssh (`ssh homelab 'bash deploy.sh'`) skips the rc files that put fnm's node,
# npx and pnpm on PATH; the local build steps need them. REMOTE_PATH_EXPORT below does the same for the target.
export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

# Production changes only from the deploy branch: refuse before any build, rsync or restart
# unless this checkout is exactly origin/deploy.
bash "${SRC_DIR}/scripts/require-deploy-checkout.sh"

HOST="${HOMELAB_HOST:-homelab}"
LOCAL=0
if [[ "${HOST}" == "local" || "$(hostname)" == "${HOST}" ]]; then LOCAL=1; fi

step() { echo; echo "▶ $*"; }
ok()   { echo "  ✓ $*"; }
fail() { echo; echo "✗ $*" >&2; exit 1; }

# The homelab runner is a system service with no login shell, so it has no XDG_RUNTIME_DIR and
# `systemctl --user` cannot find the user manager. Point it at the manager's socket directory.
if (( LOCAL )) && [[ -z "${XDG_RUNTIME_DIR:-}" ]]; then
    USER_RUNTIME_DIR="${USER_RUNTIME_DIR:-/run/user/$(id -u)}"
    if [[ -d "${USER_RUNTIME_DIR}" ]]; then export XDG_RUNTIME_DIR="${USER_RUNTIME_DIR}"; fi
fi

# Run a shell command on the deploy target.
on_target() { if (( LOCAL )); then bash -c "$1"; else ssh "${HOST}" "$1"; fi; }
# rsync prefix for a target path: empty when local, `host:` otherwise.
target() { if (( LOCAL )); then echo "$1"; else echo "${HOST}:$1"; fi; }

step "[0/5] Resolving ${HOST} home directory"
REMOTE_HOME="$(on_target 'echo $HOME')"
[[ -n "${REMOTE_HOME}" ]] || fail "could not resolve \$HOME on ${HOST}"
DEST="${REMOTE_HOME}/.argus/quick-capture"
ok "$(target "${DEST}")"

REMOTE_PATH_EXPORT='export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"'

step "[1/5] Checking host config on ${HOST}"
REQUIRE_HOST_CONFIG="${QUICK_CAPTURE_REQUIRE_HOST_CONFIG:-1}"
if [[ "${REQUIRE_HOST_CONFIG}" == "0" ]]; then
    ok "skipped (QUICK_CAPTURE_REQUIRE_HOST_CONFIG=0)"
else
    if (( LOCAL )); then
        node "${SRC_DIR}/scripts/check-host-config.mjs" \
            --env "${DEST}/.env" \
            --placeholder-links "${SRC_DIR}/links.json" \
            --default-icons "${SRC_DIR}/web/public/icons" \
            || fail "host config check failed on ${HOST}; refusing before build/sync"
    else
        DEFAULT_ICONS_FLAG=""
        if [[ -s "${SRC_DIR}/web/public/icons/apple-touch-icon.png" \
           && -s "${SRC_DIR}/web/public/icons/icon-192.png" \
           && -s "${SRC_DIR}/web/public/icons/icon-512.png" ]]; then
            DEFAULT_ICONS_FLAG="--has-default-icons"
        fi
        PLACEHOLDER_B64="$(base64 < "${SRC_DIR}/links.json" | tr -d '\n')"
        ssh "${HOST}" "${REMOTE_PATH_EXPORT} && node - --env '${DEST}/.env' --placeholder-links-b64 '${PLACEHOLDER_B64}' ${DEFAULT_ICONS_FLAG}" \
            < "${SRC_DIR}/scripts/check-host-config.mjs" \
            || fail "host config check failed on ${HOST}; refusing before build/sync"
    fi
    ok "host config verified"
fi

step "[2/5] Building server"
cd "${SRC_DIR}/server"
[[ -d node_modules ]] || pnpm install
npx tsc -b
ok "server/dist built"

step "[3/5] Building web"
cd "${SRC_DIR}/web"
[[ -d node_modules ]] || pnpm install
pnpm run build
ok "web/dist built"

step "[4/5] Syncing to $(target "${DEST}")"
on_target "mkdir -p ${DEST}/server ${DEST}/web"
rsync -a --delete "${SRC_DIR}/server/dist/" "$(target "${DEST}")/server/dist/"
rsync -a "${SRC_DIR}/server/package.json" "${SRC_DIR}/server/pnpm-lock.yaml" "${SRC_DIR}/server/pnpm-workspace.yaml" "$(target "${DEST}")/server/"
rsync -a --delete "${SRC_DIR}/web/dist/" "$(target "${DEST}")/web/dist/"
ok "dist/ synced"

step "[5/5] Installing prod deps + restarting service"
on_target "${REMOTE_PATH_EXPORT} && cd ${DEST}/server && pnpm install --prod --frozen-lockfile"
on_target "systemctl --user restart quick-capture"
ok "quick-capture restarted"

echo
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  Deploy complete — quick-capture restarted on ${HOST}"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
