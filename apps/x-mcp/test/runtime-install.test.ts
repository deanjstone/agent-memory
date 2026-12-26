import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// deploy.sh installs the runtime through scripts/install-runtime.sh. These cases run it against a
// temp app and runtime directory with a stub pnpm that records its arguments and writes the
// virtual-store entries a real install would, so no package is downloaded.

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const installScript = join(packageDir, "scripts", "install-runtime.sh");
const deployScript = join(packageDir, "deploy.sh");
const appLockfile = readFileSync(join(packageDir, "pnpm-lock.yaml"), "utf8");

let root: string;
let appDir: string;
let runtimeDir: string;
let stubDir: string;
let stubLog: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "x-mcp-runtime-"));
  appDir = join(root, "app");
  runtimeDir = join(root, "runtime");
  stubDir = join(root, "bin");
  stubLog = join(root, "pnpm.log");
  mkdirSync(appDir);
  mkdirSync(runtimeDir);
  mkdirSync(stubDir);
  writeFileSync(join(appDir, "package.json"), '{"name":"x-mcp"}\n');
  writeFileSync(join(appDir, "pnpm-lock.yaml"), appLockfile);
  writeFileSync(join(appDir, "pnpm-workspace.yaml"), "overrides:\n  hono: 4.13.26\n");
  // The stub logs its arguments and cwd, then creates the virtual-store entries named by
  // STUB_HONO and STUB_CROSS_SPAWN, as an install of those versions would.
  const stub = join(stubDir, "pnpm");
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      `echo "$(pwd) $*" >> "${stubLog}"`,
      'store="$(pwd)/node_modules/.pnpm"',
      'mkdir -p "$store/hono@$STUB_HONO" "$store/cross-spawn@$STUB_CROSS_SPAWN"',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runInstall(hono: string, crossSpawn: string) {
  return spawnSync("bash", [installScript, appDir, runtimeDir], {
    encoding: "utf8",
    env: {
      PATH: `${stubDir}:${process.env.PATH}`,
      STUB_HONO: hono,
      STUB_CROSS_SPAWN: crossSpawn,
    },
  });
}

describe("install-runtime.sh", () => {
  it("copies the app's lockfile and workspace file, then installs frozen from them", () => {
    const result = runInstall("4.13.26", "7.1.1");

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(runtimeDir, "pnpm-lock.yaml"), "utf8")).toBe(appLockfile);
    expect(existsSync(join(runtimeDir, "pnpm-workspace.yaml"))).toBe(true);
    const log = readFileSync(stubLog, "utf8");
    expect(log).toContain("install --frozen-lockfile --prod");
    expect(log).toContain(runtimeDir);
  });

  it("passes when an older pinned install is already in the runtime's virtual store", () => {
    // The live runtime holds the versions from the last deploy; pnpm keeps them as orphans.
    mkdirSync(join(runtimeDir, "node_modules", ".pnpm", "hono@4.13.14"), { recursive: true });
    mkdirSync(join(runtimeDir, "node_modules", ".pnpm", "cross-spawn@7.0.6"), { recursive: true });

    const result = runInstall("4.13.26", "7.1.1");

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(runtimeDir, "node_modules", ".pnpm", "hono@4.13.14"))).toBe(false);
  });

  it("fails when the runtime resolves a hono version the lockfile does not pin", () => {
    const result = runInstall("4.13.14", "7.1.1");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("hono 4.13.14 installed, lockfile pins 4.13.26");
  });

  it("fails when the runtime resolves an unpinned cross-spawn version", () => {
    const result = runInstall("4.13.26", "7.0.6");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("cross-spawn 7.0.6 installed, lockfile pins 7.1.1");
  });
});

describe("deploy.sh", () => {
  it("installs the runtime through install-runtime.sh, not a generated package.json", () => {
    const deploy = readFileSync(deployScript, "utf8");

    expect(deploy).toContain('scripts/install-runtime.sh" "${SRC_DIR}" "${RUNTIME_DIR}"');
    expect(deploy).not.toContain("cat > \"${RUNTIME_DIR}/package.json\"");
    expect(deploy).not.toContain('pnpm install --prefix "${RUNTIME_DIR}"');
  });
});
