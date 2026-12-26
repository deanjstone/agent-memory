import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// x-mcp deploys only on its configured deploy host: the host named by
// X_MCP_DEPLOY_HOST. deploy.sh refuses on any other host, and does so before
// the checkout guard, so the operator sees the real reason. The tests
// substitute a stub `hostname` on PATH instead of using a real host name.

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const guard = join(packageDir, "require-deploy-host.sh");
const deploy = join(packageDir, "deploy.sh");

let stubDir: string;
beforeEach(() => {
  stubDir = mkdtempSync(join(tmpdir(), "x-mcp-host-"));
});
afterEach(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

function runWithHostname(script: string, name: string, env: Record<string, string> = {}) {
  const stub = join(stubDir, "hostname");
  writeFileSync(stub, `#!/bin/sh\necho '${name}'\n`);
  chmodSync(stub, 0o755);
  const result = spawnSync("bash", [script], {
    cwd: packageDir,
    encoding: "utf8",
    env: { ...process.env, ...env, PATH: `${stubDir}:${process.env.PATH}` },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("require-deploy-host.sh", () => {
  it("lets the configured deploy host through", () => {
    expect(runWithHostname(guard, "deploy-host", { X_MCP_DEPLOY_HOST: "deploy-host" }).status).toBe(0);
  });

  it("accepts the deploy host's fully qualified name", () => {
    expect(runWithHostname(guard, "deploy-host.example.com", { X_MCP_DEPLOY_HOST: "deploy-host" }).status).toBe(0);
  });

  it.each(["dev-wsl", "builder", "staging", "deploy-host-staging", ""])(
    "refuses %j and says where x-mcp deploys",
    (name) => {
      const result = runWithHostname(guard, name, { X_MCP_DEPLOY_HOST: "deploy-host" });
      expect(result.status).toBe(1);
      expect(result.output).toMatch(/configured deploy host/i);
      expect(result.output).toContain("deploy-host");
    },
  );

  it("refuses when X_MCP_DEPLOY_HOST is unset", () => {
    const result = runWithHostname(guard, "deploy-host", { X_MCP_DEPLOY_HOST: "" });
    expect(result.status).toBe(1);
    expect(result.output).toContain("X_MCP_DEPLOY_HOST");
  });
});

describe("deploy.sh", () => {
  it("refuses off the configured deploy host before doing anything else", () => {
    const result = runWithHostname(deploy, "dev-wsl", { X_MCP_DEPLOY_HOST: "deploy-host" });
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/configured deploy host/i);
    expect(result.output).not.toContain("Refusing to deploy: ");
  });

  it("gets past the host guard on the configured deploy host", () => {
    const home = mkdtempSync(join(tmpdir(), "x-mcp-home-"));
    try {
      const result = runWithHostname(deploy, "deploy-host", { X_MCP_DEPLOY_HOST: "deploy-host", HOME: home });
      expect(result.output).not.toMatch(/configured deploy host/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
