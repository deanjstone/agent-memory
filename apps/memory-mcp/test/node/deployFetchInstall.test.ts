// deploy.sh fetch-install renders the runtime .env from Bitwarden Secrets Manager with the shared
// helper (argus-config/1416), reading the repo's keys by name from .env.example (memory-mcp/16):
// MEMORY_MCP_SUPABASE_URL and MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY always, and
// MEMORY_MCP_WORKER_TOKEN when that secret exists and is non-blank, which also writes
// MEMORY_WORKER_URL — the stdio cutover switch (argus#704, flip mechanism b). With no worker
// secret the .env stays on Supabase. Each test runs the real script and the real helper (a copy at
// test/node/fixtures/render-env.sh, installed where the host copy lives) against a throwaway HOME
// with stubbed gh, bws and pnpm, so nothing touches the real runtime or Secrets Manager.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);
const PACKAGE_DIR = path.resolve(__dirname, "../..");
const DEPLOY = path.join(PACKAGE_DIR, "deploy.sh");
const JQ_DIR = path.dirname(execFileSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).trim());

const TOKEN = "test-worker-token-value";
const WORKER_KEY = "MEMORY_MCP_WORKER_TOKEN";
const SUPABASE_ROWS = [
  { key: "MEMORY_MCP_SUPABASE_URL", value: "https://example.supabase.co" },
  { key: "MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY", value: "service-role-key" },
];

let home: string;
let runtimeDir: string;

// The Supabase rows are always in the listing; a test adds the rest, or drops them.
function bwsList(secrets: { key: string; value: string }[], withSupabase = true): string {
  const rows = withSupabase ? [...SUPABASE_ROWS, ...secrets] : secrets;
  return JSON.stringify(rows.map((s, i) => ({ id: `id-${i}`, projectId: "p", ...s })));
}

async function stub(name: string, body: string): Promise<void> {
  const file = path.join(home, "bin", name);
  await writeFile(file, `#!/usr/bin/env bash\n${body}\n`);
  await chmod(file, 0o755);
}

async function runFetchInstall(...args: string[]) {
  return execFileAsync("bash", [DEPLOY, "fetch-install", ...args], {
    env: {
      HOME: home,
      PATH: `${path.join(home, "bin")}:${JQ_DIR}:/usr/bin:/bin`,
      BWS_ACCESS_TOKEN: "stub",
      STUB_DIR: home,
    },
  });
}

async function readEnv(): Promise<string> {
  return readFile(path.join(runtimeDir, ".env"), "utf8");
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "memory-mcp-fetch-install-"));
  runtimeDir = path.join(home, ".argus/argus-context-mcp-server");
  await mkdir(path.join(home, "bin"), { recursive: true });

  // A release tarball with the layout build-publish produces.
  const build = path.join(home, "build");
  await mkdir(path.join(build, "dist/scripts"), { recursive: true });
  await writeFile(path.join(build, "dist/index.js"), "");
  await writeFile(path.join(build, "dist/scripts/sync.js"), "");
  await mkdir(path.join(build, "scripts"), { recursive: true });
  await writeFile(
    path.join(build, "scripts/first-prompt-pins.json"),
    '{"pins":[{"key":"example_pin_alpha","why":"example"}]}\n',
  );
  execFileSync("tar", ["-czf", path.join(home, "release.tar.gz"), "-C", build, "dist"]);

  await mkdir(path.join(home, "repos/argus-config/hooks"), { recursive: true });
  await writeFile(path.join(home, "repos/argus-config/hooks/mcp-memory-launch.sh"), "");

  await writeFile(path.join(home, "latest-tag"), "memory-mcp-abc1234");
  await writeFile(path.join(home, "deploy-sha"), "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0");
  await writeFile(path.join(home, "bws-list.json"), bwsList([]));
  await mkdir(path.join(home, "repos/argus-config/scripts"), { recursive: true });
  await copyFile(
    path.join(PACKAGE_DIR, "test/node/fixtures/render-env.sh"),
    path.join(home, "repos/argus-config/scripts/render-env.sh"),
  );
  await writeFile(
    path.join(home, "repos/argus-config/scripts/links.sh"),
    '#!/usr/bin/env bash\ncase "$1" in mcp) echo "https://memory.example.com/mcp" ;; cookie-domain) echo ".example.com" ;; *) exit 2 ;; esac\n',
  );

  await stub(
    "gh",
    `case "$1 $2" in
  "release list") cat "$STUB_DIR/latest-tag" ;;
  "api repos/deanjstone/agent-memory/git/ref/heads/deploy") [[ -f "$STUB_DIR/no-deploy-branch" ]] && exit 1; cat "$STUB_DIR/deploy-sha" ;;
  "api repos/deanjstone/agent-memory/compare/"*)
    release_sha="\${2##*/compare/}"; release_sha="\${release_sha%%...*}"
    if [[ -f "$STUB_DIR/relation-$release_sha" ]]; then cat "$STUB_DIR/relation-$release_sha"; else echo identical; fi ;;
  "release download") while [[ $# -gt 0 ]]; do [[ "$1" == "--dir" ]] && dir="$2"; shift; done; cp "$STUB_DIR/release.tar.gz" "$dir/" ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac`
  );
  await stub(
    "bws",
    `case "$1 $2" in
  "secret list") [[ -f "$STUB_DIR/bws-list-fails" ]] && { echo "bws: network error" >&2; exit 1; }; cat "$STUB_DIR/bws-list.json" ;;
  *) echo "unexpected bws $*" >&2; exit 1 ;;
esac`
  );
  await stub("pnpm", "exit 0");
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("deploy.sh fetch-install — the .env rendered from Secrets Manager by key (memory-mcp/16)", () => {
  it("with no worker-token secret, renders the Supabase pair and the Ollama default", async () => {
    await runFetchInstall();

    const env = await readEnv();
    expect(env.split("\n")).toContain("SUPABASE_URL='https://example.supabase.co'");
    expect(env.split("\n")).toContain("SUPABASE_SERVICE_ROLE_KEY='service-role-key'");
    expect(env.split("\n")).toContain("OLLAMA_HOST=http://localhost:11434");
    expect(env).not.toContain("MEMORY_WORKER");
  });

  it("writes the .env with mode 600 and prints no value", async () => {
    const { stdout, stderr } = await runFetchInstall();

    expect((await stat(path.join(runtimeDir, ".env"))).mode & 0o777).toBe(0o600);
    expect(stdout + stderr).not.toContain("service-role-key");
    expect(stdout + stderr).not.toContain("example.supabase.co");
  });

  it("loads back under `set -a; . .env` with every value intact", async () => {
    await runFetchInstall();

    const out = execFileSync(
      "bash",
      ["-c", `set -a; . "${path.join(runtimeDir, ".env")}"; set +a; printf '%s|%s' "$SUPABASE_URL" "$SUPABASE_SERVICE_ROLE_KEY"`],
      { encoding: "utf8" },
    );
    expect(out).toBe("https://example.supabase.co|service-role-key");
  });

  it("holds no Secrets Manager secret id and passes no token on a command line", async () => {
    const script = await readFile(DEPLOY, "utf8");
    expect(script).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    expect(script).not.toContain("--access-token");
  });

  it("with the worker secret present, adds both exports the launch script and runtime scripts read", async () => {
    await writeFile(path.join(home, "bws-list.json"), bwsList([{ key: WORKER_KEY, value: TOKEN }]));

    const { stdout, stderr } = await runFetchInstall();

    const env = await readEnv();
    expect(env).toContain("MEMORY_WORKER_URL=https://memory.example.com\n");
    expect(env.split("\n")).toContain(`MEMORY_WORKER_TOKEN='${TOKEN}'`);
    expect(env).toContain("SUPABASE_URL='https://example.supabase.co'\n");
    expect(stdout + stderr).not.toContain(TOKEN);
    expect(stdout).toContain("Worker");
  });

  it("keeps a host's first-prompt pins across a release upgrade", async () => {
    await mkdir(path.join(runtimeDir, "scripts"), { recursive: true });
    const hostPins = '{"pins":[{"key":"host_pin","why":"live"}]}\n';
    await writeFile(path.join(runtimeDir, "scripts/first-prompt-pins.json"), hostPins);

    await runFetchInstall();

    expect(await readFile(path.join(runtimeDir, "scripts/first-prompt-pins.json"), "utf8")).toBe(hostPins);
  });

  it("treats a blank worker secret as absent — the rollback path", async () => {
    await writeFile(path.join(home, "bws-list.json"), bwsList([{ key: WORKER_KEY, value: "  " }]));

    await runFetchInstall();

    expect(await readEnv()).not.toContain("MEMORY_WORKER");
  });

  it("ignores secrets with other keys, the retired lower-case worker key included", async () => {
    await writeFile(
      path.join(home, "bws-list.json"),
      bwsList([
        { key: "MEMORY_MCP_WORKER_TOKEN_OLD", value: TOKEN },
        { key: "memory-mcp-worker-token", value: TOKEN },
      ]),
    );

    await runFetchInstall();

    expect(await readEnv()).not.toContain("MEMORY_WORKER");
  });

  it("refuses two worker secrets rather than picking one", async () => {
    await writeFile(
      path.join(home, "bws-list.json"),
      bwsList([
        { key: WORKER_KEY, value: TOKEN },
        { key: WORKER_KEY, value: "other" },
      ]),
    );

    await expect(runFetchInstall()).rejects.toThrow(/more than one/);
  });

  it("fails before extracting, naming the key, when a Supabase key is missing, keeping the old .env", async () => {
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(path.join(runtimeDir, ".env"), "OLD=1\n");
    await writeFile(path.join(home, "bws-list.json"), bwsList([SUPABASE_ROWS[0]], false));

    const error = (await runFetchInstall().catch((caught: Error) => caught)) as Error;

    expect(error.message).toContain("MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY");
    expect(error.message).not.toContain("example.supabase.co");
    expect(await readEnv()).toBe("OLD=1\n");
  });

  it("fails before extracting when the shared render helper is not installed, keeping the old .env", async () => {
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(path.join(runtimeDir, ".env"), "OLD=1\n");
    await rm(path.join(home, "repos/argus-config/scripts/render-env.sh"));

    await expect(runFetchInstall()).rejects.toThrow(/render-env\.sh/);

    expect(await readEnv()).toBe("OLD=1\n");
  });

  // The config repo is being renamed argus-config -> config (argus-config#1401): the deploy copy
  // is read from ~/repos/config when it exists, else from ~/repos/argus-config.
  it("renders from ~/repos/config when the deploy copy has the new name", async () => {
    await rename(path.join(home, "repos/argus-config"), path.join(home, "repos/config"));

    await runFetchInstall();

    expect((await readEnv()).split("\n")).toContain("SUPABASE_URL='https://example.supabase.co'");
  });

  it("prefers ~/repos/config over ~/repos/argus-config for the render helper", async () => {
    await mkdir(path.join(home, "repos/config/scripts"), { recursive: true });
    await mkdir(path.join(home, "repos/config/hooks"), { recursive: true });
    await writeFile(path.join(home, "repos/config/hooks/mcp-memory-launch.sh"), "");
    await writeFile(path.join(home, "repos/config/scripts/render-env.sh"), "#!/usr/bin/env bash\necho 'new copy ran' >&2\nexit 1\n");

    await expect(runFetchInstall()).rejects.toThrow(/new copy ran/);
  });

  it("fails before extracting when the secret lookup itself fails, keeping the old .env", async () => {
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(path.join(runtimeDir, ".env"), "OLD=1\n");
    await writeFile(path.join(home, "bws-list-fails"), "");

    await expect(runFetchInstall()).rejects.toThrow();

    expect(await readEnv()).toBe("OLD=1\n");
  });

  it("does nothing when already at the latest release, so a new secret waits for the next one", async () => {
    await runFetchInstall();
    await writeFile(path.join(home, "bws-list.json"), bwsList([{ key: WORKER_KEY, value: TOKEN }]));

    const { stdout } = await runFetchInstall();

    expect(stdout).toContain("already at latest release");
    expect(await readEnv()).not.toContain("MEMORY_WORKER");
  });

  it("--force reinstalls the current release, so a flip or rollback takes effect now", async () => {
    await runFetchInstall();
    await writeFile(path.join(home, "bws-list.json"), bwsList([{ key: WORKER_KEY, value: TOKEN }]));

    await runFetchInstall("--force");

    expect((await readEnv()).split("\n")).toContain(`MEMORY_WORKER_TOKEN='${TOKEN}'`);

    await writeFile(path.join(home, "bws-list.json"), bwsList([]));
    await runFetchInstall("--force");

    expect(await readEnv()).not.toContain("MEMORY_WORKER");
  });
});

describe(".env.example", () => {
  it("lists every variable the rendered .env carries, each with the BWS key that supplies it", async () => {
    const example = await readFile(path.join(PACKAGE_DIR, ".env.example"), "utf8");
    for (const [name, key] of [
      ["SUPABASE_URL", "MEMORY_MCP_SUPABASE_URL"],
      ["SUPABASE_SERVICE_ROLE_KEY", "MEMORY_MCP_SUPABASE_SERVICE_ROLE_KEY"],
      ["MEMORY_WORKER_TOKEN", "MEMORY_MCP_WORKER_TOKEN"],
    ]) {
      expect(example).toMatch(new RegExp(`# BWS secret ${key}:[^\\n]*\\n${name}=\\n`));
    }
  });

  it("carries a placeholder only: no variable has a value", async () => {
    const example = await readFile(path.join(PACKAGE_DIR, ".env.example"), "utf8");
    for (const line of example.split("\n").filter((entry) => /^[A-Z][A-Z0-9_]*=/.test(entry))) {
      expect(line).toMatch(/^[A-Z][A-Z0-9_]*=$/);
    }
  });
});

// Installing a release is the deploy (argus-config#507, #519, #600): fetch-install takes
// the newest release the deploy branch contains, and nothing newer, and refuses a named
// release that is not that one. The stub answers `gh api compare/<sha>...<deploy>` with
// the relation in relation-<sha> (identical when absent).
describe("deploy.sh fetch-install — held to the deploy branch (argus-config#600)", () => {
  const installed = () => readFile(path.join(runtimeDir, ".deployed-version"), "utf8");

  it("installs the newest release the deploy branch contains, skipping one main built after it", async () => {
    await writeFile(path.join(home, "latest-tag"), "memory-mcp-newer99\nmemory-mcp-abc1234");
    await writeFile(path.join(home, "relation-newer99"), "behind");

    const { stdout } = await runFetchInstall();

    expect((await installed()).trim()).toBe("memory-mcp-abc1234");
    expect(stdout).toContain("memory-mcp-abc1234");
  });

  it("takes a release built from a commit before deploy (ahead)", async () => {
    await writeFile(path.join(home, "relation-abc1234"), "ahead");

    await runFetchInstall();

    expect((await installed()).trim()).toBe("memory-mcp-abc1234");
  });

  it("installs nothing, and says so, when no release is contained in deploy", async () => {
    await writeFile(path.join(home, "relation-abc1234"), "behind");

    const { stdout, stderr } = await runFetchInstall();

    expect(stdout + stderr).toContain("nothing to install");
    await expect(readFile(path.join(runtimeDir, ".env"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("refuses when there is no deploy branch, before touching secrets or the runtime", async () => {
    await writeFile(path.join(home, "no-deploy-branch"), "");

    await expect(runFetchInstall()).rejects.toThrow(/deploy branch does not exist/);
    await expect(readFile(path.join(runtimeDir, ".env"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("refuses a named release that is not the one on deploy", async () => {
    await writeFile(path.join(home, "latest-tag"), "memory-mcp-newer99\nmemory-mcp-abc1234");
    await writeFile(path.join(home, "relation-newer99"), "behind");

    await expect(runFetchInstall("memory-mcp-newer99")).rejects.toThrow(/refusing to install it/);
    await expect(readFile(path.join(runtimeDir, ".env"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("accepts a named release that is the one on deploy", async () => {
    await runFetchInstall("memory-mcp-abc1234");

    expect((await installed()).trim()).toBe("memory-mcp-abc1234");
  });

  it("rejects an argument that is neither --force nor a release tag", async () => {
    await expect(runFetchInstall("v1.2.3")).rejects.toThrow();
  });
});

describe("a retired CONTEXT_MEMORY_LAYOUT line is dropped on redeploy", () => {
  // Nothing reads the old layout switch any more (argus#835), and the cairn
  // contract drops the old name from the runtime env.
  it("does not carry the old layout line forward", async () => {
    await runFetchInstall();
    const env = await readEnv();
    await writeFile(path.join(runtimeDir, ".env"), `${env}CONTEXT_MEMORY_LAYOUT=flat\n`);
    await writeFile(path.join(home, "latest-tag"), "memory-mcp-def5678");

    await runFetchInstall();

    expect(await readEnv()).not.toContain("CONTEXT_MEMORY_LAYOUT");
  });

  it("--force drops it too", async () => {
    await runFetchInstall();
    const env = await readEnv();
    await writeFile(path.join(runtimeDir, ".env"), `${env}CONTEXT_MEMORY_LAYOUT=flat\n`);

    await runFetchInstall("--force");

    expect(await readEnv()).not.toContain("CONTEXT_MEMORY_LAYOUT");
  });
});

describe("fetch-install units are named memory-mcp-fetch-install (cairn rename, memory-mcp/198)", () => {
  const ENVS = ["wsl2", "homelab"] as const;
  const RETIRED_UNIT_NAME = ["argus-context", "fetch-install"].join("-");

  for (const env of ENVS) {
    it(`${env} ships the service and timer under the new name`, async () => {
      for (const suffix of ["service", "timer"]) {
        const unit = path.join(PACKAGE_DIR, "systemd", env, `memory-mcp-fetch-install.${suffix}`);
        expect((await stat(unit)).isFile()).toBe(true);
      }
    });
  }

  it("no tracked file outside this test still names the retired unit", async () => {
    const tracked = execFileSync("git", ["-C", PACKAGE_DIR, "ls-files"], { encoding: "utf8" })
      .split("\n")
      .filter((file) => file && file !== "test/node/deployFetchInstall.test.ts");
    const namingFiles: string[] = [];
    for (const file of tracked) {
      const text = await readFile(path.join(PACKAGE_DIR, file), "utf8");
      if (text.includes(RETIRED_UNIT_NAME)) namingFiles.push(file);
    }
    expect(namingFiles).toEqual([]);
  });
});
