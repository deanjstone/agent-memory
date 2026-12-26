#!/usr/bin/env bash
# Installs the deployed runtime's packages from the app's own lockfile and overrides, then checks
# that the runtime resolved the pinned hono and cross-spawn versions.
# Usage: install-runtime.sh <app dir> <runtime dir>
# The runtime's package.json, pnpm-lock.yaml and pnpm-workspace.yaml are copies of the app's, so
# `--frozen-lockfile` installs exactly the versions the app pins and the overrides apply.
set -euo pipefail

appDir="$1"
runtimeDir="$2"
scriptDir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

for file in package.json pnpm-lock.yaml pnpm-workspace.yaml; do
  cp "${appDir}/${file}" "${runtimeDir}/${file}"
done

# Remove the previous install first: pnpm keeps orphaned copies in node_modules/.pnpm, and the
# pin check reads that directory, so an old version would fail a correct install.
rm -rf "${runtimeDir}/node_modules"
(cd "$runtimeDir" && pnpm install --frozen-lockfile --prod --silent)
node "${scriptDir}/check-runtime-pins.mjs" "${appDir}/pnpm-lock.yaml" "$runtimeDir"
