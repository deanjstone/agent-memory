// scripts/bws-env.sh (memory-mcp/16): runs one command with values read from Bitwarden Secrets
// Manager by key name, as environment variables. The deploy workflow uses it for the Cloudflare
// values, so no repository secret holds one. Each test runs the real script against a stub bws.
import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(__dirname, "../../scripts/bws-env.sh");
const JQ_DIR = path.dirname(execFileSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).trim());

let home: string;

const listing = (rows: { key: string; value: string }[]) =>
  JSON.stringify(rows.map((row, index) => ({ id: `id-${index}`, projectId: "p", ...row })));

async function run(args: string[], extraEnv: Record<string, string> = {}) {
  return execFileAsync("bash", [SCRIPT, ...args], {
    env: {
      HOME: home,
      PATH: `${path.join(home, "bin")}:${JQ_DIR}:/usr/bin:/bin`,
      BWS_ACCESS_TOKEN: "stub-token",
      STUB_DIR: home,
      ...extraEnv,
    },
  });
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "bws-env-"));
  await mkdir(path.join(home, "bin"), { recursive: true });
  // The stub records the token it was handed by environment, and rejects `--access-token`.
  const stub = path.join(home, "bin", "bws");
  await writeFile(
    stub,
    `#!/usr/bin/env bash
case " $* " in *" --access-token "*) echo "token on the command line" >&2; exit 9 ;; esac
[ "$1 $2" = "secret list" ] || { echo "unexpected bws $*" >&2; exit 1; }
printf '%s' "$BWS_ACCESS_TOKEN" > "$STUB_DIR/seen-token"
[ -f "$STUB_DIR/bws-fails" ] && exit 1
cat "$STUB_DIR/bws-list.json"
`,
  );
  await chmod(stub, 0o755);
  await writeFile(
    path.join(home, "bws-list.json"),
    listing([
      { key: "MEMORY_MCP_CF_API_TOKEN", value: "api-token-value" },
      { key: "MEMORY_MCP_CF_ACCOUNT_ID", value: "account-value" },
      { key: "MEMORY_MCP_CF_D1_TOKEN", value: "d1-token-value" },
    ]),
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("bws-env.sh", () => {
  it("runs the command with each key exported under its variable name", async () => {
    const { stdout } = await run([
      "MEMORY_MCP_CF_D1_TOKEN=CLOUDFLARE_API_TOKEN",
      "MEMORY_MCP_CF_ACCOUNT_ID=CLOUDFLARE_ACCOUNT_ID",
      "--",
      "bash",
      "-c",
      'printf "%s/%s" "$CLOUDFLARE_API_TOKEN" "$CLOUDFLARE_ACCOUNT_ID"',
    ]);
    expect(stdout).toBe("d1-token-value/account-value");
  });

  it("uses the key as the variable name when none is given", async () => {
    const { stdout } = await run(["MEMORY_MCP_CF_API_TOKEN", "--", "bash", "-c", 'printf "%s" "$MEMORY_MCP_CF_API_TOKEN"']);
    expect(stdout).toBe("api-token-value");
  });

  it("hands bws the token by environment, never on its command line", async () => {
    await run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"]);
    expect(await readFile(path.join(home, "seen-token"), "utf8")).toBe("stub-token");
  });

  it("does not pass the access token on to the command", async () => {
    const { stdout } = await run(["MEMORY_MCP_CF_API_TOKEN", "--", "bash", "-c", 'printf "[%s]" "${BWS_ACCESS_TOKEN:-}"']);
    expect(stdout).toBe("[]");
  });

  it("exits with the command's own status", async () => {
    await expect(run(["MEMORY_MCP_CF_API_TOKEN", "--", "bash", "-c", "exit 7"])).rejects.toMatchObject({ code: 7 });
  });

  it("fails closed on a missing key, naming it, and runs nothing", async () => {
    const marker = path.join(home, "ran");
    const error = (await run(["MEMORY_MCP_ABSENT", "--", "touch", marker]).catch((caught: Error) => caught)) as Error & {
      stderr: string;
    };
    expect(error.stderr).toContain("MEMORY_MCP_ABSENT");
    expect(error.stderr).not.toContain("api-token-value");
    await expect(stat(marker)).rejects.toThrow(/ENOENT/);
  });

  it("fails closed on a key present twice", async () => {
    await writeFile(
      path.join(home, "bws-list.json"),
      listing([
        { key: "MEMORY_MCP_CF_API_TOKEN", value: "one" },
        { key: "MEMORY_MCP_CF_API_TOKEN", value: "two" },
      ]),
    );
    await expect(run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"])).rejects.toMatchObject({
      stderr: expect.stringContaining("more than once"),
    });
  });

  it("fails closed on an empty value", async () => {
    await writeFile(path.join(home, "bws-list.json"), listing([{ key: "MEMORY_MCP_CF_API_TOKEN", value: "  " }]));
    await expect(run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"])).rejects.toMatchObject({
      stderr: expect.stringContaining("empty"),
    });
  });

  it("fails closed when bws fails, without a value in the message", async () => {
    await writeFile(path.join(home, "bws-fails"), "");
    await expect(run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"])).rejects.toMatchObject({
      stderr: expect.stringContaining("could not read Secrets Manager"),
    });
  });

  it("needs a token, from the environment or ~/.bws_token", async () => {
    await expect(run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"], { BWS_ACCESS_TOKEN: "" })).rejects.toMatchObject({
      stderr: expect.stringContaining("BWS_ACCESS_TOKEN"),
    });
    await writeFile(path.join(home, ".bws_token"), "BWS_ACCESS_TOKEN=file-token\n");
    await run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"], { BWS_ACCESS_TOKEN: "" });
    expect(await readFile(path.join(home, "seen-token"), "utf8")).toBe("file-token");
  });

  it("registers each value with ::add-mask:: under GitHub Actions, so the runner redacts it", async () => {
    const { stdout } = await run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"], { GITHUB_ACTIONS: "true" });
    expect(stdout).toContain("::add-mask::api-token-value");
  });

  it("prints no value outside GitHub Actions", async () => {
    const { stdout, stderr } = await run(["MEMORY_MCP_CF_API_TOKEN", "--", "true"]);
    expect(stdout + stderr).not.toContain("api-token-value");
  });

  it("rejects a malformed call", async () => {
    await expect(run(["MEMORY_MCP_CF_API_TOKEN"])).rejects.toMatchObject({ code: 2 });
    await expect(run(["--", "true"])).rejects.toMatchObject({ code: 2 });
    await expect(run(["lower_case=X", "--", "true"])).rejects.toMatchObject({ code: 2 });
  });
});
