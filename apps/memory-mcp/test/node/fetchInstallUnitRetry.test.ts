// The fetch-install service fires once a day. After a boot the timer's
// catch-up run starts before the network is up, `deploy.sh fetch-install` dies
// on `error connecting to api.github.com`, and with no retry the next attempt
// is a day away (argus#965, #964).
//
// A --user unit cannot order itself after network-online.target: that target
// belongs to the system manager, so `After=`/`Wants=` on it do nothing in a user
// manager. The retry is a bounded `Restart=on-failure` instead. These tests pin
// the directives on every machine's units so a unit edit cannot quietly drop them.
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

describe.each(["wsl2", "homelab", "laptop"])("%s memory-mcp-fetch-install.service", (env) => {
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

// homelab#689 / homelab#709: a boot-time catch-up run waits its turn in the
// catch-up lane. The wrapper lives in the homelab repo, so the unit must still
// run deploy.sh directly when the wrapper file is absent.
const LANE_WRAPPER = "repos/homelab/services/catchup-lane/catchup-heavy.sh";
const LANE_WAIT_SEC = 7200; // CATCHUP_LANE_WAIT_SEC default
const IO_WAIT_SEC = 900; // CATCHUP_IO_WAIT_SEC default
const JOB_RUN_SEC = 1800; // fetch-install's own run time, generous for pnpm install
const KILL_GRACE_SEC = 30; // timeout --kill-after=30

describe("homelab memory-mcp-fetch-install.service catch-up lane", () => {
  const load = async () =>
    parseUnit(
      await readFile(
        path.join(PACKAGE_DIR, "systemd", "homelab", "memory-mcp-fetch-install.service"),
        "utf8",
      ),
    );

  it("starts the job through the catch-up lane wrapper", async () => {
    const { Service } = await load();
    expect(Service!.ExecStart).toContain(LANE_WRAPPER);
  });

  it("falls back to running deploy.sh directly when the wrapper file is absent", async () => {
    const { Service } = await load();
    const execStart = Service!.ExecStart!;
    expect(execStart).toMatch(/if \[ -f "\$lane" ]; then exec bash "\$lane" /);
    expect(execStart).toMatch(/exec bash "\$HOME\/repos\/agent-memory\/apps\/memory-mcp\/deploy\.sh" fetch-install'$/);
  });

  it("does not cap the job itself, so behaviour outside the boot window is unchanged", async () => {
    const { Service } = await load();
    expect(Service!.Environment ?? "").not.toContain("CATCHUP_JOB_MAX_SEC");
  });

  it("gives the start timeout room for the lane wait, the I/O wait and the job", async () => {
    const { Service } = await load();
    const required = LANE_WAIT_SEC + IO_WAIT_SEC + JOB_RUN_SEC + KILL_GRACE_SEC;
    expect(seconds(Service!.TimeoutStartSec!)).toBeGreaterThan(required);
  });
});
