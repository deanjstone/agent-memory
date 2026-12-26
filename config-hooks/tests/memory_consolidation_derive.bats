#!/usr/bin/env bats
# memory-consolidation-derive.sh — the derive prompt teaches the delete evidence rule
# that consolidation_engine.py enforces.

load test_helper.bash

setup() {
  REPO_ROOT="$(repo_root)"
  VAULT_DIR="$(mktemp -d)"
  export CONSOLIDATION_VAULT="$VAULT_DIR"
 # A private prompt path: the default is a fixed /tmp file that parallel tests
 # under `bats --jobs` overwrite between setup and assertion.
  export CONSOLIDATION_PROMPT_FILE="$VAULT_DIR/derive-prompt.md"
  PROMPT="$(bash "$REPO_ROOT/hooks/memory-consolidation-derive.sh")"
}

teardown() {
  rm -rf "$VAULT_DIR"
}

@test "renders a prompt file at CONSOLIDATION_PROMPT_FILE" {
  [ -f "$PROMPT" ]
  [ "$PROMPT" = "$CONSOLIDATION_PROMPT_FILE" ]
}

@test "the prompt teaches the evidence rule: the retired registry, all five evidence classes, sufficiency with age only supporting, mixed pages to critical, and the inbound-wikilink check" {
  grep -qF "$VAULT_DIR/.consolidation/retired.json" "$PROMPT" || { echo "case: names the retired registry under the vault" >&2; return 1; }
  for cls in entity-absent target-retired tool-retired contradicted issue-retired; do
    grep -qF "\`$cls\`" "$PROMPT" || { echo "case: missing class $cls" >&2; return 1; }
  done
  grep -qiF "two judgment classes" "$PROMPT" || { echo "case: sufficiency rule" >&2; return 1; }
  grep -qiF "age is supporting only" "$PROMPT" || { echo "case: age only supports" >&2; return 1; }
  grep -qiF "mixed page" "$PROMPT" || { echo "case: mixed pages go to critical" >&2; return 1; }
  grep -qF "Check inbound wikilinks first" "$PROMPT" || { echo "case: inbound-wikilink check" >&2; return 1; }
}

@test "every delete in the output example carries well-formed evidence" {
  run python3 - "$PROMPT" <<'PY'
import json, re, sys
text = open(sys.argv[1]).read()
block = re.search(r"## Step 3.*?```json\n(.*?)\n```", text, re.S).group(1)
findings = json.loads(block)["findings"]
deletes = [f for f in findings if f["action"] == "delete"]
classes = {"entity-absent", "target-retired", "tool-retired", "contradicted", "issue-retired"}
assert deletes, "no delete in the example"
for f in deletes:
    ev = f.get("evidence")
    assert isinstance(ev, list) and ev, f"delete without evidence: {f}"
    for item in ev:
        assert set(item) == {"class", "cite"}, item
        assert item["class"] in classes, item
print("ok")
PY
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
}

# Flat memory layout: the same findings schema, repo-relative
# paths under MEMORY/, and no index-drift category.
render_flat() {
  FLAT_VAULT="$(mktemp -d)"
  mkdir -p "$FLAT_VAULT/MEMORY"
  FLAT_PROMPT="$FLAT_VAULT/derive-flat.md"
  CONSOLIDATION_VAULT="$FLAT_VAULT" CONSOLIDATION_PROMPT_FILE="$FLAT_PROMPT" \
    bash "$REPO_ROOT/hooks/memory-consolidation-derive.sh" >/dev/null
}

@test "no 02.MEMORY path anywhere, example paths use MEMORY/, replace-line is declared not applicable and has no example" {
  render_flat
  if grep -qF "02.MEMORY" "$FLAT_PROMPT"; then echo "case: 02.MEMORY path in the flat prompt" >&2; return 1; fi
  grep -qF '"file": "MEMORY/project_dead.md"' "$FLAT_PROMPT" || { echo "case: example file path" >&2; return 1; }
  grep -qF '"into": "MEMORY/primary.md"' "$FLAT_PROMPT" || { echo "case: example merge target" >&2; return 1; }
  grep -qF "$FLAT_VAULT/MEMORY/" "$FLAT_PROMPT" || { echo "case: vault MEMORY/ path" >&2; return 1; }
  grep -qF '(`MEMORY/x.md`)' "$FLAT_PROMPT" || { echo "case: relative link form" >&2; return 1; }
  grep -qF "replace-line" "$FLAT_PROMPT" || { echo "case: replace-line mentioned" >&2; return 1; }
  grep -qiF "not applicable" "$FLAT_PROMPT" || { echo "case: replace-line not applicable" >&2; return 1; }
  grep -qF "regenerates" "$FLAT_PROMPT" || { echo "case: hubs regenerate" >&2; return 1; }
  if grep -qF '"action": "replace-line"' "$FLAT_PROMPT"; then echo "case: replace-line example" >&2; return 1; fi
  if grep -qF "_index-" "$FLAT_PROMPT"; then echo "case: _index- reference" >&2; return 1; fi
  rm -rf "$FLAT_VAULT"
}

@test "the flat example JSON still parses and every delete carries evidence" {
  render_flat
  run python3 - "$FLAT_PROMPT" <<'PY'
import json, re, sys
text = open(sys.argv[1]).read()
block = re.search(r"## Step 3.*?```json\n(.*?)\n```", text, re.S).group(1)
findings = json.loads(block)["findings"]
assert {f["action"] for f in findings} == {"delete", "merge", "promote", "critical"}, findings
assert all(f["file"].startswith("MEMORY/") for f in findings)
assert all(f.get("evidence") for f in findings if f["action"] == "delete")
print("ok")
PY
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  rm -rf "$FLAT_VAULT"
}
