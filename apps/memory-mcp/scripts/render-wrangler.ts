// Fills the `@@MEMORY_MCP_<KEY>@@` placeholders of wrangler.jsonc (memory-mcp/16) and writes the
// result to a gitignored file that wrangler reads with --config. The D1 database id is a private
// value, so the committed config carries none.
//
//   tsx scripts/render-wrangler.ts [--template wrangler.jsonc] [--out wrangler.deploy.jsonc]
//
// A placeholder name is both the environment variable and the Bitwarden Secrets Manager key
// (`MEMORY_MCP_D1_DATABASE_ID`). A value missing from the environment is read from Secrets
// Manager with `bws secret list` (BWS_ACCESS_TOKEN in the environment, never on a command line).
// A value is never printed and never put in an error. Under GitHub Actions each value is first
// registered with `::add-mask::`, so the runner redacts it from every later log line.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  placeholderKeys,
  readBwsTokenFile,
  renderTemplate,
  resolveValues,
  routeAndZone,
  WORKER_ROUTE_KEY,
  ZONE_NAME_KEY,
  type Exec,
} from "./renderWranglerPlan.js";

const execFileAsync = promisify(execFile);
const exec: Exec = async (file, args) => (await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024 })).stdout;

function option(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

async function main(): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const argv = process.argv.slice(2);
  const templatePath = resolve(repoRoot, option(argv, "--template") ?? "wrangler.jsonc");
  const outPath = resolve(repoRoot, option(argv, "--out") ?? "wrangler.deploy.jsonc");
  const template = readFileSync(templatePath, "utf8");
  const keys = placeholderKeys(template);
  // bws lives in ~/.local/bin on the hosts, which a runner's or a systemd job's PATH may lack.
  if (process.env.HOME) process.env.PATH = `${process.env.PATH ?? ""}:${process.env.HOME}/.local/bin`;
  // No workflow step passes a token (docs/direct-deploy.md): on the deploy host the read-only token
  // comes from ~/.bws_token, as scripts/bws-env.sh reads it. The value is never printed.
  if (!process.env.BWS_ACCESS_TOKEN && process.env.HOME) {
    const tokenFile = resolve(process.env.HOME, ".bws_token");
    const token = existsSync(tokenFile) ? readBwsTokenFile(readFileSync(tokenFile, "utf8")) : undefined;
    if (token) process.env.BWS_ACCESS_TOKEN = token;
  }
  const envForRender: Record<string, string | undefined> = { ...process.env };
  if (!envForRender[WORKER_ROUTE_KEY] || !envForRender[ZONE_NAME_KEY]) {
    const configDir = [
      process.env.MEMORY_MCP_CONFIG_DIR,
      process.env.HOME ? resolve(process.env.HOME, "repos/config") : undefined,
      process.env.HOME ? resolve(process.env.HOME, "repos/argus-config") : undefined,
    ].find((candidate) => candidate && existsSync(resolve(candidate, "scripts/links.sh")));
    if (!configDir) {
      throw new Error(
        `no value for: ${[WORKER_ROUTE_KEY, ZONE_NAME_KEY].filter((key) => !envForRender[key]).join(", ")} ` +
          "(set them in the environment, or install the config repo's scripts/links.sh)",
      );
    }
    const links = resolve(configDir, "scripts/links.sh");
    const [mcpUrl, cookieDomain] = await Promise.all([
      exec("bash", [links, "mcp", "memory"]),
      exec("bash", [links, "cookie-domain"]),
    ]);
    const derived = routeAndZone(mcpUrl.trim(), cookieDomain.trim());
    envForRender[WORKER_ROUTE_KEY] ??= derived.route;
    envForRender[ZONE_NAME_KEY] ??= derived.zone;
  }
  const values = await resolveValues(keys, envForRender, exec);
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const key of keys) console.log(`::add-mask::${values[key]}`);
  }
  writeFileSync(outPath, renderTemplate(template, values), { mode: 0o600 });
  chmodSync(outPath, 0o600);
  console.log(`render-wrangler: wrote ${outPath} (${keys.length} values)`);
}

main().catch((error: unknown) => {
  console.error(`render-wrangler: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
