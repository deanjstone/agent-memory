#!/usr/bin/env bash
# Install the pinned gitleaks for test.yml, so the scrub scan (scripts/scrub-scan.sh) runs in CI
# on every push (quick-capture#23).
#
#   bash scripts/ci/install-gitleaks.sh <dir>     puts `gitleaks` in <dir>
#
# Downloads the Linux x64 release tarball from gitleaks/gitleaks, refuses it unless its SHA-256
# is the pinned one, then extracts the binary. No pipe to a shell. To move to a newer release,
# change GITLEAKS_VERSION and GITLEAKS_SHA256 together (the digest is in the release's
# gitleaks_<version>_checksums.txt). QC_GITLEAKS_SHA256 and GITLEAKS_DOWNLOAD_BASE exist for the
# test, which serves a local file.
set -euo pipefail

GITLEAKS_VERSION=8.30.1
GITLEAKS_SHA256="${QC_GITLEAKS_SHA256:-551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb}"
asset="gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"
base="${GITLEAKS_DOWNLOAD_BASE:-https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}}"

[ "$#" -eq 1 ] || { echo "usage: $0 <dir>" >&2; exit 2; }
dest="$1"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

curl -fsSL "$base/$asset" -o "$work/$asset"
actual="$(sha256sum "$work/$asset" | cut -d' ' -f1)"
if [ "$actual" != "$GITLEAKS_SHA256" ]; then
  echo "install-gitleaks: checksum mismatch for $asset (expected $GITLEAKS_SHA256, got $actual); installed nothing" >&2
  exit 1
fi

mkdir -p "$dest"
tar -xzf "$work/$asset" -C "$work" gitleaks
install -m 755 "$work/gitleaks" "$dest/gitleaks"
echo "install-gitleaks: gitleaks $GITLEAKS_VERSION installed in $dest"
