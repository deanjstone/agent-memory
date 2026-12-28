// The fetch-install service fires once a day. After a boot the timer's
// catch-up run starts before the network is up, `deploy.sh fetch-install` dies
// on `error connecting to api.github.com`, and with no retry the next attempt
// is a day away (argus#965, #964).
//
// A --user unit cannot order itself after network-online.target: that target
// belongs to the system manager, so `After=`/`Wants=` on it do nothing in a user
// manager. The retry is a bounded `Restart=on-failure` instead. These tests pin
// the directives on both machines' units so a unit edit cannot quietly drop them.
import { describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const PACKAGE_DIR = path.resolve(__dirname, "../..");

type UnitFile = Record<string, Record<string, string>>;

function parseUnit(text: string): UnitFile {
  const unit: UnitFile = {};
  let section = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[(.+)]$/.exec(line);
    if (header) {
      section = header[1]!;
      unit[section] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1 || section === "") continue;
    unit[section]![line.slice(0, eq)] = line.slice(eq + 1);
  }
  return unit;
}

function seconds(value: string): number {
  const match = /^(\d+)\s*(s|sec|min|m|h)?$/.exec(value);
  if (!match) throw new Error(`unrecognised duration: ${value}`);
  const unitSeconds = { s: 1, sec: 1, min: 60, m: 60, h: 3600 }[match[2] ?? "s"]!;
  return Number(match[1]) * unitSeconds;
}

describe("memory-mcp systemd units", () => {
  it("no unit names the old memory-mcp repo path", async () => {
    const systemdDir = path.join(PACKAGE_DIR, "systemd");
    const envs = await readdir(systemdDir);
    const offenders: string[] = [];
    for (const env of envs) {
      const envDir = path.join(systemdDir, env);
      const units = await readdir(envDir);
      for (const unit of units) {
        const text = await readFile(path.join(envDir, unit), "utf8");
        if (text.includes("repos/memory-mcp")) {
          offenders.push(`${env}/${unit}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe.each(["wsl2", "homelab"])("%s memory-mcp-fetch-install.service", (env) => {
  const load = async () =>
    parseUnit(
      await readFile(
        path.join(PACKAGE_DIR, "systemd", env, "memory-mcp-fetch-install.service"),
        "utf8",
      ),
    );

  it("retries a failed run", async () => {
    const { Service } = await load();
    expect(Service!.Restart).toBe("on-failure");
    expect(seconds(Service!.RestartSec!)).toBeGreaterThanOrEqual(60);
  });

  it("keeps the retries bounded by a start limit that can actually trip", async () => {
    const { Unit, Service } = await load();
    const burst = Number(Unit!.StartLimitBurst);
    const interval = seconds(Unit!.StartLimitIntervalSec!);
    expect(burst).toBeGreaterThan(1);
    // Restarts spaced RestartSec apart must land inside the interval, or the
    // limit never counts them and a persistent failure retries forever.
    expect(burst * seconds(Service!.RestartSec!)).toBeLessThan(interval);
  });

  it("covers the boot window: retries span at least 60 minutes", async () => {
    const { Unit, Service } = await load();
    const span = (Number(Unit!.StartLimitBurst) - 1) * seconds(Service!.RestartSec!);
    expect(span).toBeGreaterThanOrEqual(60 * 60);
  });

  it("stays a oneshot", async () => {
    const { Service } = await load();
    expect(Service!.Type).toBe("oneshot");
  });

  it("runs deploy.sh from the agent-memory clone", async () => {
    const { Service } = await load();
    expect(Service!.ExecStart).toContain("repos/agent-memory/apps/memory-mcp/deploy.sh");
    expect(Service!.ExecStart).not.toContain("repos/memory-mcp/deploy.sh");
  });
});
