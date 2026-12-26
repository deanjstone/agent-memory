import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The units are built here and installed by the owner (argus#999). They are never enabled
// by this package, so the tests read them as text and run systemd-analyze over a copy.

const unitDir = fileURLToPath(new URL("../../systemd/", import.meta.url));
const service = readFileSync(join(unitDir, "x-daily-pull.service"), "utf8");
const timer = readFileSync(join(unitDir, "x-daily-pull.timer"), "utf8");

const directive = (text: string, key: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith(`${key}=`))
    .map((line) => line.slice(key.length + 1));

describe("x-daily-pull.service", () => {
  it("is a oneshot with no Restart, so an expired session is never retried", () => {
    expect(directive(service, "Type")).toEqual(["oneshot"]);
    expect(directive(service, "Restart")).toEqual([]);
  });

  it("calls node and the CLI by absolute path through the fnm default alias", () => {
    const [exec] = directive(service, "ExecStart");
    expect(exec.startsWith("%h/.local/share/fnm/aliases/default/bin/node ")).toBe(true);
    expect(exec).toContain("%h/.argus/x-mcp/dist/cli.js daily-pull");
    expect(service).not.toMatch(/node-versions\/v\d/);
    expect(directive(service, "Environment")[0]).toMatch(/^PATH=%h\/\.local\/share\/fnm\/aliases\/default\/bin:/);
  });

  it("caps the pass and runs in the directory that holds .env", () => {
    const [exec] = directive(service, "ExecStart");
    expect(exec).toContain("--ingest-max 20");
    expect(exec).toContain("--distil-max 25");
    expect(directive(service, "WorkingDirectory")).toEqual(["%h/.argus/x-mcp"]);
  });

  it("writes into the renamed vault", () => {
    expect(directive(service, "ExecStart")[0]).toContain("--vault %h/cairn ");
  });

  it("is ordered before vault-maintain", () => {
    expect(directive(service, "Before")).toEqual(["vault-maintain.service"]);
  });
});

describe("x-daily-pull.timer", () => {
  it("fires at 02:10 and its service timeout ends before vault-maintain at 03:15", () => {
    expect(directive(timer, "OnCalendar")).toEqual(["*-*-* 02:10:00"]);
    expect(directive(service, "TimeoutStartSec")).toEqual(["1h"]);
    const startMinutes = 2 * 60 + 10;
    expect(startMinutes + 60).toBeLessThan(3 * 60 + 15);
  });

  it("installs under timers.target", () => {
    expect(directive(timer, "WantedBy")).toEqual(["timers.target"]);
  });
});

const hasAnalyze = spawnSync("systemd-analyze", ["--version"]).status === 0;

describe.skipIf(!hasAnalyze)("systemd-analyze verify", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "x-daily-units-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("accepts both units, with the install paths stood in by stubs", () => {
    // %h expands to the real home, which has no deployed node on a CI runner. Verify a copy
    // whose %h is a scratch directory holding the executables the units name.
    const node = join(home, ".local/share/fnm/aliases/default/bin/node");
    mkdirSync(join(home, ".local/share/fnm/aliases/default/bin"), { recursive: true });
    writeFileSync(node, "#!/bin/sh\n");
    chmodSync(node, 0o755);
    mkdirSync(join(home, ".argus/x-mcp/dist"), { recursive: true });
    writeFileSync(join(home, ".argus/x-mcp/dist/cli.js"), "");

    const dir = join(home, "units");
    mkdirSync(dir);
    for (const name of ["x-daily-pull.service", "x-daily-pull.timer"]) {
      cpSync(join(unitDir, name), join(dir, name));
      writeFileSync(join(dir, name), readFileSync(join(dir, name), "utf8").replaceAll("%h", home));
    }

    const files = [join(dir, "x-daily-pull.service"), join(dir, "x-daily-pull.timer")];
    const verify = (...flags: string[]) => spawnSync("systemd-analyze", [...flags, "verify", ...files], { encoding: "utf8" });
    // `--user` needs a user manager and its runtime directory, which a CI runner without a login
    // session lacks ("Failed to initialize manager"). Plain `verify` checks the same directives.
    let result = verify("--user");
    if (`${result.stdout}${result.stderr}`.includes("Failed to initialize manager")) result = verify();
    expect(`${result.stdout}${result.stderr}`.trim()).toBe("");
    expect(result.status).toBe(0);
  });
});
