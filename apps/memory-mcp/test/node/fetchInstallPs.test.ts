// fetch-install.ps1 is the Windows counterpart of `deploy.sh fetch-install`'s
// Worker cutover switch (argus#875, build half of argus#817): it reads the
// Secrets Manager secret `MEMORY_MCP_WORKER_TOKEN` and points the Windows Claude
// Code `claude-memory` MCP entry at the Worker. Each test runs the real script
// under pwsh against a scratch copy of .claude.json with a stubbed `bws`, so
// nothing touches the real config or Secrets Manager. Skipped where there is no
// pwsh (the GitHub runners have it; WSL2 reaches the Windows one as pwsh.exe).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(__dirname, "../../fetch-install.ps1");

function findPwsh(): string | null {
  for (const candidate of ["pwsh", "pwsh.exe"]) {
    try {
      execFileSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" });
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

const PWSH = findPwsh();
// A Windows pwsh reached from WSL2 needs Windows-form paths.
const WINDOWS_PWSH = PWSH?.endsWith(".exe") === true;
const native = (p: string): string =>
  WINDOWS_PWSH ? execFileSync("wslpath", ["-w", p], { encoding: "utf8" }).trim() : p;

const TOKEN = "test-worker-token-value-0123456789abcdef0123456789abcdef0123456789ab";
const OLD_AUTH = "Bearer stale-token-from-before";
const WORKER_BASE = "https://memory.example.com";
const WORKER_URL = `${WORKER_BASE}/mcp`;

let dir: string;
let configPath: string;
let bwsStub: string;

interface Result {
  code: number;
  out: string;
}

async function writeConfig(claudeMemory: unknown | undefined): Promise<void> {
  // claude-memory goes first so a restore that moves it to the end shows.
  const mcpServers: Record<string, unknown> = {};
  if (claudeMemory !== undefined) mcpServers["claude-memory"] = claudeMemory;
  mcpServers.other = { type: "http", url: "https://other.example/mcp" };
  await writeFile(
    configPath,
    JSON.stringify(
      { numStartups: 7, projects: { "C:/x": { allowedTools: [], mcpServers: {} } }, mcpServers },
      null,
      2,
    ),
  );
}

async function writeSecrets(secrets: { key: string; value: string }[]): Promise<void> {
  await writeFile(
    path.join(dir, "bws-secrets.json"),
    JSON.stringify(secrets.map((s, i) => ({ id: `id-${i}`, projectId: "p", ...s }))),
  );
}

async function run(...args: string[]): Promise<Result> {
  try {
    const { stdout, stderr } = await execFileAsync(
      PWSH!,
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        native(SCRIPT),
        "-ConfigPath",
        native(configPath),
        "-BwsPath",
        native(bwsStub),
        "-TokenSource",
        "Bws",
        "-WorkerBaseUrl",
        WORKER_BASE,
        ...args,
      ],
      // WSLENV carries the variable across the WSL2 -> Windows boundary; elsewhere it is inert.
      { env: { ...process.env, BWS_ACCESS_TOKEN: "stub-access-token", WSLENV: "BWS_ACCESS_TOKEN" } },
    );
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

async function readConfig(): Promise<any> {
  return JSON.parse(await readFile(configPath, "utf8"));
}

describe.skipIf(PWSH === null)("fetch-install.ps1", () => {
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "fetch-install-ps-"));
    configPath = path.join(dir, ".claude.json");
    bwsStub = path.join(dir, "bws.ps1");
    // Prints the secrets file, like `bws secret list -o json`.
    await writeFile(bwsStub, `Get-Content -Raw (Join-Path $PSScriptRoot 'bws-secrets.json')\n`);
    await writeSecrets([{ key: "MEMORY_MCP_WORKER_TOKEN", value: TOKEN }]);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("points an http claude-memory entry at the Worker and keeps the rest of the file", async () => {
    await writeConfig({ type: "http", url: WORKER_URL, headers: { Authorization: OLD_AUTH } });

    const result = await run();

    expect(result.code, result.out).toBe(0);
    const config = await readConfig();
    expect(config.mcpServers["claude-memory"]).toEqual({
      type: "http",
      url: WORKER_URL,
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(config.numStartups).toBe(7);
    expect(config.mcpServers.other).toEqual({ type: "http", url: "https://other.example/mcp" });
    expect(config.projects["C:/x"]).toEqual({ allowedTools: [], mcpServers: {} });
  });

  it("never prints the token", async () => {
    await writeConfig({ type: "http", url: WORKER_URL, headers: { Authorization: OLD_AUTH } });

    const dry = await run("-DryRun");
    const real = await run();

    expect(dry.out).not.toContain(TOKEN);
    expect(real.out).not.toContain(TOKEN);
  });

  it("-DryRun reports the change and writes nothing", async () => {
    await writeConfig({ type: "http", url: WORKER_URL, headers: { Authorization: OLD_AUTH } });
    const before = await readFile(configPath, "utf8");

    const result = await run("-DryRun");

    expect(result.code, result.out).toBe(0);
    expect(result.out).toMatch(/dry run/i);
    expect(result.out).toContain("headers.Authorization");
    expect(await readFile(configPath, "utf8")).toBe(before);
    expect(existsSync(`${configPath}.claude-memory.before-worker.json`)).toBe(false);
  });

  it("is idempotent: a second run changes nothing", async () => {
    await writeConfig({ type: "http", url: WORKER_URL, headers: { Authorization: OLD_AUTH } });
    await run();
    const afterFirst = await readFile(configPath, "utf8");

    const second = await run();

    expect(second.code, second.out).toBe(0);
    expect(second.out).toMatch(/already/i);
    expect(await readFile(configPath, "utf8")).toBe(afterFirst);
  });

  it("-Remove restores the entry as it was before the first run", async () => {
    const original = { type: "http", url: WORKER_URL, headers: { Authorization: OLD_AUTH } };
    await writeConfig(original);
    await run();
    await run(); // a re-run must not overwrite the saved original

    const result = await run("-Remove");

    expect(result.code, result.out).toBe(0);
    const restored = await readConfig();
    expect(restored.mcpServers["claude-memory"]).toEqual(original);
    // Back where it was among its siblings, not moved to the end.
    expect(Object.keys(restored.mcpServers)).toEqual(["claude-memory", "other"]);
    expect(existsSync(`${configPath}.claude-memory.before-worker.json`)).toBe(false);
  });

  it("-Remove with nothing to restore changes nothing and says so", async () => {
    await writeConfig({ type: "http", url: WORKER_URL, headers: { Authorization: OLD_AUTH } });
    const before = await readFile(configPath, "utf8");

    const result = await run("-Remove");

    expect(result.code, result.out).toBe(0);
    expect(result.out).toMatch(/nothing to restore/i);
    expect(await readFile(configPath, "utf8")).toBe(before);
  });

  it("creates the entry when there is none, and -Remove then deletes it", async () => {
    await writeConfig(undefined);

    const install = await run();
    expect(install.code, install.out).toBe(0);
    expect((await readConfig()).mcpServers["claude-memory"]).toEqual({
      type: "http",
      url: WORKER_URL,
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    const remove = await run("-Remove");
    expect(remove.code, remove.out).toBe(0);
    expect((await readConfig()).mcpServers["claude-memory"]).toBeUndefined();
  });

  it("writes MEMORY_WORKER_URL and MEMORY_WORKER_TOKEN into a stdio entry's env, and -Remove drops them", async () => {
    await writeConfig({
      type: "stdio",
      command: "node",
      args: ["C:\\argus\\dist\\index.js"],
      env: { SUPABASE_URL: "https://x.supabase.co" },
    });

    const install = await run();
    expect(install.code, install.out).toBe(0);
    expect((await readConfig()).mcpServers["claude-memory"].env).toEqual({
      SUPABASE_URL: "https://x.supabase.co",
      MEMORY_WORKER_URL: WORKER_BASE,
      MEMORY_WORKER_TOKEN: TOKEN,
    });

    const remove = await run("-Remove");
    expect(remove.code, remove.out).toBe(0);
    expect((await readConfig()).mcpServers["claude-memory"].env).toEqual({
      SUPABASE_URL: "https://x.supabase.co",
    });
  });

  it.each([
    ["absent", [] as { key: string; value: string }[], /no .*MEMORY_MCP_WORKER_TOKEN/i],
    ["blank", [{ key: "MEMORY_MCP_WORKER_TOKEN", value: "   " }], /blank/i],
    [
      "duplicated",
      [
        { key: "MEMORY_MCP_WORKER_TOKEN", value: "a" },
        { key: "MEMORY_MCP_WORKER_TOKEN", value: "b" },
      ],
      /more than one/i,
    ],
  ])("leaves the config alone when the secret is %s", async (_label, secrets, message) => {
    await writeConfig({ type: "http", url: WORKER_URL, headers: { Authorization: OLD_AUTH } });
    await writeSecrets(secrets);
    const before = await readFile(configPath, "utf8");

    const result = await run();

    expect(result.code).not.toBe(0);
    expect(result.out).toMatch(message);
    expect(await readFile(configPath, "utf8")).toBe(before);
  });

  it("refuses to touch a config that is not valid JSON", async () => {
    await writeFile(configPath, "{ not json");

    const result = await run();

    expect(result.code).not.toBe(0);
    expect(result.out).toMatch(/not valid json/i);
    expect(await readFile(configPath, "utf8")).toBe("{ not json");
  });

  it("refuses a missing config rather than creating one", async () => {
    const result = await run();

    expect(result.code).not.toBe(0);
    expect(result.out).toMatch(/not found/i);
    expect(existsSync(configPath)).toBe(false);
  });
});
