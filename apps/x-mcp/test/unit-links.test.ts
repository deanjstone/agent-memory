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
    `#!/bin/sh\nif [ -n "\${STUB_NEEDS_BUS:-}" ] && [ -z "\${XDG_RUNTIME_DIR:-}" ]; then echo "Failed to connect to bus: No medium found" >&2; exit 1; fi\necho "$@" >> "${stubLog}"\nif [ "$2" = "is-enabled" ]; then cat "${stubEnabled}"; fi\nexit 0\n`,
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

  it("reloads the user manager when the deploy runs with XDG_RUNTIME_DIR unset", () => {
    const runtimeRoot = join(root, "run-user");
    mkdirSync(join(runtimeRoot, String(process.getuid?.() ?? 0)), { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, SYSTEMCTL: join(root, "systemctl"), STUB_NEEDS_BUS: "1", RUNTIME_USER_ROOT: runtimeRoot };
    delete env.XDG_RUNTIME_DIR;
    const result = spawnSync("bash", [linkScript, src, dest], { encoding: "utf8", env });
    expect(result.status, result.stderr).toBe(0);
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

  it("repoints an enable link that still points into a retired checkout", () => {
    const retired = join(root, "retired-checkout", "x-daily-pull.timer");
    mkdirSync(join(root, "retired-checkout"), { recursive: true });
    writeFileSync(retired, "[Timer]\n");
    const wants = join(dest, "timers.target.wants");
    mkdirSync(wants, { recursive: true });
    symlinkSync(retired, join(wants, "x-daily-pull.timer"));

    expect(run(linkScript, [src, dest]).status).toBe(0);
    expect(readlinkSync(join(wants, "x-daily-pull.timer"))).toBe(join(dest, "x-daily-pull.timer"));
  });

  it("creates no enable link for a timer that is not enabled", () => {
    writeFileSync(stubEnabled, "disabled\n");
    expect(run(linkScript, [src, dest]).status).toBe(0);
    expect(existsSync(join(dest, "timers.target.wants", "x-daily-pull.timer"))).toBe(false);
  });

  it("refuses units that resolve inside a CI runner workspace", () => {
    const runnerSrc = join(root, "actions-runner", "_work", "agent-memory", "agent-memory", "apps", "x-mcp", "systemd");
    mkdirSync(runnerSrc, { recursive: true });
    writeFileSync(join(runnerSrc, "x-daily-pull.service"), "[Service]\n");
    writeFileSync(join(runnerSrc, "x-daily-pull.timer"), "[Timer]\n");
    const result = run(linkScript, [runnerSrc, dest]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("CI runner workspace");
  });
});

describe("deploy.sh wiring", () => {
  it("copies the units into the runtime directory and links them from there", () => {
    const deploy = readFileSync(join(packageDir, "deploy.sh"), "utf8");
    expect(deploy).toContain('rsync -a --delete "${SRC_DIR}/systemd/" "${RUNTIME_DIR}/systemd/"');
    expect(deploy).toContain('scripts/link-units.sh" "${RUNTIME_DIR}/systemd" "${HOME}/.config/systemd/user"');
    expect(deploy).not.toContain('link-units.sh" "${SRC_DIR}/systemd"');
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
