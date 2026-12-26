import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// deploy.sh writes the runtime .env through scripts/render-runtime-env.sh (x-mcp#10, the secrets
// standard in argus-config docs/instructions/secrets.md): AUTH_DIR, then every variable of
// .env.example rendered from Bitwarden Secrets Manager by argus-config's render-env.sh. These cases
// stub that helper so no BWS call is made, and check the script's own part: the file it composes,
// its mode, and that a failed render leaves the old .env alone.

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts", "render-runtime-env.sh");
const example = readFileSync(join(root, ".env.example"), "utf8");

let dir: string;
let runtime: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "x-mcp-render-"));
  runtime = join(dir, "runtime");
  mkdirSync(runtime);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for render-env.sh that records its arguments and writes `body` to `--out`. */
function stubHelper(body: string, exitCode = 0): string {
  const path = join(dir, "render-env.sh");
  writeFileSync(
    path,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${dir}/helper-args"
[ ${exitCode} -eq 0 ] || { echo "render-env: stub failure" >&2; exit ${exitCode}; }
while [ "$#" -gt 0 ]; do case "$1" in --out) out="$2"; shift 2 ;; *) shift ;; esac; done
printf '%b' ${JSON.stringify(body)} > "$out"
`,
  );
  chmodSync(path, 0o755);
  return path;
}

function run(helper: string, args: string[] = [runtime]) {
  const result = spawnSync("bash", [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, RENDER_ENV: helper },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe(".env.example", () => {
  const variables = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]);

  it("names the BWS key above every variable it lists, apart from the token", () => {
    const lines = example.split("\n");
    for (const variable of variables.filter((name) => name !== "BWS_ACCESS_TOKEN")) {
      const index = lines.findIndex((line) => line.startsWith(`${variable}=`));
      expect(lines[index - 1], variable).toMatch(/^# BWS secret X_MCP_[A-Z0-9_]+: \S/);
    }
  });

  it("holds a placeholder, never a value", () => {
    for (const line of example.split("\n").filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l))) {
      expect(line).toMatch(/^[A-Z][A-Z0-9_]*=$/);
    }
  });

  it("lists the re-auth address and keeps the optional proxy keys named but commented out", () => {
    expect(variables).toContain("X_MCP_REAUTH_ADDRESS");
    for (const name of ["PROXY_URL", "PROXY_USERNAME", "PROXY_PASSWORD"]) {
      expect(variables).not.toContain(name);
      expect(example).toMatch(new RegExp(`^# ${name}=$`, "m"));
    }
    for (const key of ["X_MCP_PROXY_URL", "X_MCP_PROXY_USERNAME", "X_MCP_PROXY_PASSWORD"]) {
      expect(example).toContain(`# BWS secret ${key}:`);
    }
  });

  it("parses under the real render-env.sh when argus-config is on this host", () => {
    const helper = ["config", "argus-config"].map((name) => join(homedir(), "repos", name, "scripts", "render-env.sh")).find(existsSync);
    if (!helper) return;
    const bws = join(dir, "bws");
    writeFileSync(bws, `#!/bin/sh\necho '[{"key":"X_MCP_REAUTH_ADDRESS","value":"agent@example.org"}]'\n`);
    chmodSync(bws, 0o755);
    const result = spawnSync("bash", [helper, "--example", join(root, ".env.example"), "--out", join(dir, "out.env"), "--dry-run"], {
      encoding: "utf8",
      env: { ...process.env, BWS_BIN: bws, BWS_ACCESS_TOKEN: "test-token-not-real" },
    });
    expect(`${result.stdout}${result.stderr}`).toContain("X_MCP_REAUTH_ADDRESS set");
    expect(result.status).toBe(0);
  });
});

describe("render-runtime-env.sh", () => {
  it("writes AUTH_DIR, then the rendered values, to <runtime>/.env with mode 600", () => {
    const result = run(stubHelper("X_MCP_REAUTH_ADDRESS='agent@example.org'\n"));
    expect(result.status).toBe(0);
    const env = readFileSync(join(runtime, ".env"), "utf8");
    expect(env.split("\n")[0]).toBe(`AUTH_DIR=${join(runtime, "auth")}`);
    expect(env).toContain("X_MCP_REAUTH_ADDRESS='agent@example.org'\n");
    expect(statSync(join(runtime, ".env")).mode & 0o777).toBe(0o600);
  });

  it("hands the helper this repo's .env.example and leaves no temp file behind", () => {
    run(stubHelper("X_MCP_REAUTH_ADDRESS='a'\n"));
    const args = readFileSync(join(dir, "helper-args"), "utf8").split("\n");
    expect(args[args.indexOf("--example") + 1]).toBe(join(root, ".env.example"));
    expect(spawnSync("ls", ["-A", runtime], { encoding: "utf8" }).stdout.trim()).toBe(".env");
  });

  it("leaves an existing .env as it was and fails when the render fails", () => {
    writeFileSync(join(runtime, ".env"), "OLD=1\n");
    const result = run(stubHelper("", 1));
    expect(result.status).not.toBe(0);
    expect(readFileSync(join(runtime, ".env"), "utf8")).toBe("OLD=1\n");
    expect(spawnSync("ls", ["-A", runtime], { encoding: "utf8" }).stdout.trim()).toBe(".env");
  });

  it("refuses when the helper is not there, naming RENDER_ENV", () => {
    const result = run(join(dir, "missing.sh"));
    expect(result.status).toBe(1);
    expect(result.output).toContain("RENDER_ENV");
  });

  it("finds the helper under either name of the config repo, the new one first", () => {
    for (const name of ["argus-config", "config"]) {
      const scripts = join(dir, "repos", name, "scripts");
      mkdirSync(scripts, { recursive: true });
      copyFileSync(stubHelper(`FROM='${name}'\n`), join(scripts, "render-env.sh"));
      const { RENDER_ENV: _, ...env } = process.env;
      const result = spawnSync("bash", [script, runtime], { cwd: root, encoding: "utf8", env: { ...env, HOME: dir } });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(runtime, ".env"), "utf8")).toContain(`FROM='${name}'`);
    }
  });

  it("refuses a runtime directory that does not exist", () => {
    const result = run(stubHelper("X=1\n"), [join(dir, "nowhere")]);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/does not exist/);
  });

  it("never prints a rendered value", () => {
    const result = run(stubHelper("X_MCP_REAUTH_ADDRESS='secret-looking-value'\n"));
    expect(result.output).not.toContain("secret-looking-value");
  });
});
