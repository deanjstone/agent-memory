#!/usr/bin/env bash
# SessionStart trigger for the store→files reconciler (ADR-005 decision 3).
# Nudges the systemd unit; it does NOT run the reconciler itself.
#
# That indirection is the whole point. The reconciler's first real run writes
# hundreds of mirror files and makes a commit — measured at ~25s. SessionStart
# hooks here carry 10-15s timeouts, and a hook doing git work can be killed at 10s
# while everything reports fine. Handing off to the unit means the work cannot be
# killed by a hook timeout, and there is exactly one execution path to reason
# about rather than an inline copy and a timer copy that can drift.
#
# Contract, same as carryover-signal.sh: this must NEVER fail session start.
# No systemctl, no unit installed, unit masked, D-Bus unavailable — every one
# degrades to silence and exit 0.

set -uo pipefail

UNIT="memory-reconcile.service"

# `command -v` rather than assuming: a hook runs outside an interactive login
# shell and inherits none of ~/.zshrc's PATH.
command -v systemctl >/dev/null 2>&1 || exit 0

# --no-block so the hook returns immediately instead of waiting on the run.
# 2>/dev/null because a missing or masked unit is a provisioning question, not
# something to shout about at every session start.
systemctl --user start --no-block "$UNIT" 2>/dev/null || exit 0

exit 0
