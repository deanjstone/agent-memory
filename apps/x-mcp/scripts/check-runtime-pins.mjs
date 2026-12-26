#!/usr/bin/env node
// Checks that the runtime install resolved the versions the app's lockfile pins for the
// security-pinned packages. The runtime installs from the same lockfile, so a copy that differs
// means the lockfile was not used. Usage: check-runtime-pins.mjs <app pnpm-lock.yaml> <runtime dir>
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PINNED_PACKAGES = ["hono", "cross-spawn"];

/** Versions the lockfile pins for each pinned package, read from its package entries. */
export function lockedVersions(lockfileText) {
  const locked = new Map(PINNED_PACKAGES.map((name) => [name, new Set()]));
  for (const match of lockfileText.matchAll(/^ {2}(hono|cross-spawn)@(\d+\.\d+\.\d+)\s*:/gm)) {
    locked.get(match[1]).add(match[2]);
  }
  return locked;
}

/** Versions present in the runtime's pnpm virtual store, for each pinned package. */
export function installedVersions(runtimeDir) {
  const installed = new Map(PINNED_PACKAGES.map((name) => [name, new Set()]));
  const store = join(runtimeDir, "node_modules", ".pnpm");
  if (!existsSync(store)) {
    return installed;
  }
  for (const entry of readdirSync(store)) {
    const match = /^(hono|cross-spawn)@(\d+\.\d+\.\d+)/.exec(entry);
    if (match) {
      installed.get(match[1]).add(match[2]);
    }
  }
  return installed;
}

/** Problems found by comparing the installed versions with the locked ones; empty when they match. */
export function findProblems(locked, installed) {
  const problems = [];
  if (installed.get("hono").size === 0) {
    problems.push("hono is not installed in the runtime");
  }
  for (const name of PINNED_PACKAGES) {
    const allowed = locked.get(name);
    for (const version of installed.get(name)) {
      if (!allowed.has(version)) {
        const pinned = [...allowed].join(", ") || "no version";
        problems.push(`${name} ${version} installed, lockfile pins ${pinned}`);
      }
    }
  }
  return problems;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const [lockfilePath, runtimeDir] = process.argv.slice(2);
  if (!lockfilePath || !runtimeDir) {
    console.error("usage: check-runtime-pins.mjs <app pnpm-lock.yaml> <runtime dir>");
    process.exit(2);
  }
  const locked = lockedVersions(readFileSync(lockfilePath, "utf8"));
  const problems = findProblems(locked, installedVersions(runtimeDir));
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`✗ runtime pin mismatch: ${problem}`);
    }
    process.exit(1);
  }
  console.log(`  ✓ runtime resolves the lockfile pins for ${PINNED_PACKAGES.join(", ")}`);
}
