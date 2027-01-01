// deploy.sh install-units: memory-mcp's systemd user units moved here from
// argus-config (argus-config#338 decision 2), so this package now installs
// them itself. Each test runs the real script against a throwaway HOME with a
// stubbed systemctl, so nothing touches the real user manager, from a throwaway
// checkout whose origin/deploy is at HEAD (argus/1071: install scripts run only from
// deploy, so the script refuses from any other checkout).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { git, makeCheckout, type DeployCheckout } from "./fixtures/deployCheckout.js";

const execFileAsync = promisify(execFile);
const CHECKOUT_PATHS = ["deploy.sh", "systemd", "scripts/require-deploy-checkout.sh"];

let checkout: DeployCheckout;
let PACKAGE_DIR: string;
let DEPLOY: string;
let home: string;
let unitDir: string;
let systemctlLog: string;

async function runInstallUnits(...args: string[]) {
  return execFileAsync("bash", [DEPLOY, "install-units", ...args], {
    env: {
      HOME: home,
      PATH: `${path.join(home, "bin")}:/usr/bin:/bin`,
      SYSTEMCTL_LOG: systemctlLog,
    },
  });
}

beforeEach(async () => {
  checkout = makeCheckout(CHECKOUT_PATHS, true);
  PACKAGE_DIR = checkout.repo;
  DEPLOY = path.join(PACKAGE_DIR, "deploy.sh");
  home = await mkdtemp(path.join(tmpdir(), "memory-mcp-units-"));
  unitDir = path.join(home, ".config/systemd/user");
  systemctlLog = path.join(home, "systemctl.log");
  await mkdir(path.join(home, "bin"), { recursive: true });
  const stub = path.join(home, "bin/systemctl");
  await writeFile(stub, '#!/usr/bin/env bash\necho "$*" >> "$SYSTEMCTL_LOG"\n');
  await chmod(stub, 0o755);
  await writeFile(systemctlLog, "");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(checkout.work, { recursive: true, force: true });
});

describe("deploy.sh install-units", () => {
  it("links every wsl2 unit into ~/.config/systemd/user", async () => {
    await runInstallUnits("wsl2");

    for (const unit of [
      "memory-reconcile.service",
      "memory-reconcile.timer",
      "memory-mcp-fetch-install.service",
      "memory-mcp-fetch-install.timer",
    ]) {
      const dst = path.join(unitDir, unit);
      expect((await lstat(dst)).isSymbolicLink()).toBe(true);
      expect(await readlink(dst)).toBe(path.join(PACKAGE_DIR, "systemd/wsl2", unit));
    }
  });

  it("links only the homelab variants on homelab, with no reconciler", async () => {
    await runInstallUnits("homelab");

    expect(await readlink(path.join(unitDir, "memory-mcp-fetch-install.timer"))).toBe(
      path.join(PACKAGE_DIR, "systemd/homelab/memory-mcp-fetch-install.timer"),
    );
    await expect(lstat(path.join(unitDir, "memory-reconcile.timer"))).rejects.toThrow();
  });

  it("links every laptop unit, reconciler included, and no WSL2 or homelab unit", async () => {
    await runInstallUnits("laptop");

    for (const unit of [
      "memory-reconcile.service",
      "memory-reconcile.timer",
      "memory-mcp-fetch-install.service",
      "memory-mcp-fetch-install.timer",
    ]) {
      const dst = path.join(unitDir, unit);
      expect((await lstat(dst)).isSymbolicLink()).toBe(true);
      expect(await readlink(dst)).toBe(path.join(PACKAGE_DIR, "systemd/laptop", unit));
    }
  });

  it("reloads the manager, then enables and starts each timer", async () => {
    await runInstallUnits("wsl2");

    const log = (await readFile(systemctlLog, "utf8")).trim().split("\n");
    expect(log[0]).toBe("--user daemon-reload");
    expect(log).toContain("--user enable --now memory-reconcile.timer");
    expect(log).toContain("--user enable --now memory-mcp-fetch-install.timer");
    expect(log.some((line) => line.includes(".service"))).toBe(false);
  });

  it("repoints a link that still targets the old argus-config copy", async () => {
    await mkdir(unitDir, { recursive: true });
    const dst = path.join(unitDir, "memory-reconcile.timer");
    await execFileAsync("ln", ["-s", "/nonexistent/argus-config/memory-reconcile.timer", dst]);

    await runInstallUnits("wsl2");

    expect(await readlink(dst)).toBe(path.join(PACKAGE_DIR, "systemd/wsl2/memory-reconcile.timer"));
  });

  it("repoints a link that still targets the argus checkout (the cutover from argus/1071)", async () => {
    await mkdir(unitDir, { recursive: true });
    const dst = path.join(unitDir, "memory-mcp-fetch-install.timer");
    await execFileAsync("ln", [
      "-s",
      "/old/home/user/repos/argus/apps/memory-mcp/systemd/wsl2/memory-mcp-fetch-install.timer",
      dst,
    ]);

    await runInstallUnits("wsl2");

    expect(await readlink(dst)).toBe(
      path.join(PACKAGE_DIR, "systemd/wsl2/memory-mcp-fetch-install.timer"),
    );
  });

  it("leaves the retired argus-context units linked, for cairn/676 to remove", async () => {
    await mkdir(unitDir, { recursive: true });
    const retired = path.join(unitDir, ["argus-context", "fetch-install.timer"].join("-"));
    await execFileAsync("ln", ["-s", "/nonexistent/retired.timer", retired]);

    await runInstallUnits("wsl2");

    expect(await readlink(retired)).toBe("/nonexistent/retired.timer");
    expect(await readFile(systemctlLog, "utf8")).not.toContain(["argus-context", "fetch-install"].join("-"));
  });

  it("never clobbers a real file at the destination", async () => {
    await mkdir(unitDir, { recursive: true });
    const dst = path.join(unitDir, "memory-reconcile.service");
    await writeFile(dst, "hand-written\n");

    const { stdout } = await runInstallUnits("wsl2");

    expect(await readFile(dst, "utf8")).toBe("hand-written\n");
    expect(stdout).toContain("memory-reconcile.service is a real file");
  });

  it("re-running on the same checkout leaves the links and timers as they were", async () => {
    await runInstallUnits("wsl2");
    const links = await Promise.all(
      ["memory-mcp-fetch-install.service", "memory-mcp-fetch-install.timer"].map((unit) =>
        readlink(path.join(unitDir, unit)),
      ),
    );

    const { stdout } = await runInstallUnits("wsl2");

    expect(stdout).toContain("memory-mcp-fetch-install.timer already linked");
    for (const [index, unit] of ["memory-mcp-fetch-install.service", "memory-mcp-fetch-install.timer"].entries()) {
      expect(await readlink(path.join(unitDir, unit))).toBe(links[index]);
    }
  });

  it("refuses an unknown or missing environment", async () => {
    await expect(runInstallUnits("windows")).rejects.toThrow();
    await expect(runInstallUnits("Laptop")).rejects.toThrow();
    await expect(runInstallUnits()).rejects.toThrow();
    expect(await readFile(systemctlLog, "utf8")).toBe("");
  });

  it("refuses from a checkout that is not exactly origin/deploy, and links nothing", async () => {
    git(PACKAGE_DIR, "commit", "-q", "--allow-empty", "-m", "chore: ahead of deploy");

    await expect(runInstallUnits("wsl2")).rejects.toThrow(/Refusing to deploy: HEAD is/);
    await expect(lstat(path.join(unitDir, "memory-reconcile.timer"))).rejects.toThrow();
    expect(await readFile(systemctlLog, "utf8")).toBe("");
  });

  it("refuses when origin has no deploy branch, and links nothing", async () => {
    await rm(checkout.work, { recursive: true, force: true });
    checkout = makeCheckout(CHECKOUT_PATHS, false);
    PACKAGE_DIR = checkout.repo;
    DEPLOY = path.join(PACKAGE_DIR, "deploy.sh");

    await expect(runInstallUnits("wsl2")).rejects.toThrow(/origin\/deploy does not exist/);
    await expect(lstat(path.join(unitDir, "memory-reconcile.timer"))).rejects.toThrow();
  });
});
