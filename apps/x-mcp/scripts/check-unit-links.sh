#!/usr/bin/env bash
# Fail unless every unit in <src-dir> is a symlink in <dest-dir> that resolves to the same
# file in <src-dir>. Usage: check-unit-links.sh <src-dir> <dest-dir>.
# Prints one line per unit that is missing, not a symlink, or linked elsewhere, and exits 1.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: check-unit-links.sh <src-dir> <dest-dir>" >&2
  exit 2
fi

SRC_DIR="$1"
DEST_DIR="$2"
failures=0

for unit_path in "$SRC_DIR"/*.service "$SRC_DIR"/*.timer; do
  unit_name="$(basename "$unit_path")"
  dest_path="$DEST_DIR/$unit_name"
  if [[ ! -L "$dest_path" ]]; then
    echo "check-unit-links: $unit_name is not linked in $DEST_DIR" >&2
    failures=$((failures + 1))
    continue
  fi
  actual="$(readlink -f "$dest_path")"
  expected="$(readlink -f "$unit_path")"
  if [[ "$actual" != "$expected" ]]; then
    echo "check-unit-links: $unit_name links to $actual, expected $expected" >&2
    failures=$((failures + 1))
  fi
done

if [[ $failures -gt 0 ]]; then
  exit 1
fi
echo "check-unit-links: all units link to $SRC_DIR"
