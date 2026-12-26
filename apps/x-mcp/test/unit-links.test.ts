import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// deploy.sh points the x-daily-pull units at this checkout's systemd/ directory and
// reloads the user manager. These tests run both scripts against temp directories and a
// stub systemctl that logs its arguments, so no real unit is touched.

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const linkScript = join(packageDir, "scripts", "link-units.sh");
const checkScript = join(packageDir, "scripts", "check-unit-links.sh");

let root: string;
let src: string;
let dest: string;
let stubLog: string;
let stubEnabled: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "x-mcp-units-"));
  src = join(root, "checkout", "systemd");
  dest = join(root, "user-units");
  mkdirSync(src, { recursive: true });
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(src, "x-daily-pull.service"), "[Service]\n");
  writeFileSync(join(src, "x-daily-pull.timer"), "[Timer]\n");
  stubLog = join(root, "systemctl.log");
  stubEnabled = join(root, "is-enabled.out");
  writeFileSync(stubEnabled, "enabled\n");
  const stub = join(root, "systemctl");
  writeFileSync(
    stub,
    `#!/bin/sh\necho "$@" >> "${stubLog}"\nif [ "$2" = "is-enabled" ]; then cat "${stubEnabled}"; fi\nexit 0\n`,
  );
  chmodSync(stub, 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(script: string, args: string[]) {
  const result = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, SYSTEMCTL: join(root, "systemctl") },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("link-units.sh", () => {
  it("links both units to the checkout's copy and reloads systemd", () => {
    const result = run(linkScript, [src, dest]);
    expect(result.status).toBe(0);
    for (const unit of ["x-daily-pull.service", "x-daily-pull.timer"]) {
      expect(lstatSync(join(dest, unit)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(dest, unit))).toBe(join(src, unit));
    }
    expect(readFileSync(stubLog, "utf8")).toContain("--user daemon-reload");
  });

  it("repoints a unit that is linked into a retired checkout", () => {
    const retired = join(root, "retired-checkout", "systemd");
    mkdirSync(retired, { recursive: true });
    writeFileSync(join(retired, "x-daily-pull.service"), "old\n");
    symlinkSync(join(retired, "x-daily-pull.service"), join(dest, "x-daily-pull.service"));

    expect(run(linkScript, [src, dest]).status).toBe(0);
    expect(readlinkSync(join(dest, "x-daily-pull.service"))).toBe(join(src, "x-daily-pull.service"));
  });

  it("restarts an enabled timer so the new schedule applies", () => {
    expect(run(linkScript, [src, dest]).status).toBe(0);
    expect(readFileSync(stubLog, "utf8")).toContain("--user try-restart x-daily-pull.timer");
  });

  it("leaves a disabled timer alone", () => {
    writeFileSync(stubEnabled, "disabled\n");
    expect(run(linkScript, [src, dest]).status).toBe(0);
    expect(readFileSync(stubLog, "utf8")).not.toContain("try-restart");
  });

  it("refuses to replace a unit file that is not a symlink", () => {
    writeFileSync(join(dest, "x-daily-pull.timer"), "hand-written\n");
    const result = run(linkScript, [src, dest]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("x-daily-pull.timer");
    expect(readFileSync(join(dest, "x-daily-pull.timer"), "utf8")).toBe("hand-written\n");
  });
});

describe("deploy.sh wiring", () => {
  it("links the checkout's units into the user unit directory on every deploy", () => {
    const deploy = readFileSync(join(packageDir, "deploy.sh"), "utf8");
    expect(deploy).toContain('scripts/link-units.sh" "${SRC_DIR}/systemd" "${HOME}/.config/systemd/user"');
  });
});

describe("check-unit-links.sh", () => {
  it("passes when both units link to the checkout", () => {
    run(linkScript, [src, dest]);
    expect(run(checkScript, [src, dest]).status).toBe(0);
  });

  it("fails and names the unit when a link points anywhere else", () => {
    run(linkScript, [src, dest]);
    const elsewhere = join(root, "retired-checkout", "x-daily-pull.timer");
    mkdirSync(join(root, "retired-checkout"), { recursive: true });
    writeFileSync(elsewhere, "[Timer]\n");
    rmSync(join(dest, "x-daily-pull.timer"));
    symlinkSync(elsewhere, join(dest, "x-daily-pull.timer"));

    const result = run(checkScript, [src, dest]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("x-daily-pull.timer");
  });

  it("fails when a unit is not linked at all", () => {
    expect(existsSync(join(dest, "x-daily-pull.service"))).toBe(false);
    const result = run(checkScript, [src, dest]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("x-daily-pull.service");
  });
});
