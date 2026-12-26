// argus#792: MCP_DEV_ALLOW_UNAUTHENTICATED serves /mcp with no auth on a
// loopback host. It belongs in a gitignored .dev.vars only, never in a
// committed wrangler config, where `vars` would ship it with every deploy.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const PACKAGE_DIR = path.resolve(__dirname, "../..");
const TSX = path.join(PACKAGE_DIR, "node_modules/.bin/tsx");

describe("committed wrangler configs", () => {
  for (const file of ["wrangler.jsonc", "wrangler.test.jsonc"]) {
    it(`${file} does not set the dev-only auth opt-in`, async () => {
      const config = await readFile(path.join(PACKAGE_DIR, file), "utf8");
      expect(config).not.toContain("MCP_DEV_ALLOW_UNAUTHENTICATED");
    });
  }
});

// memory-mcp/16: the D1 database id is a private value (a Cloudflare id). wrangler.jsonc names it
// as a placeholder; scripts/render-wrangler.ts writes the real one into a gitignored copy that
// wrangler reads with --config, so the committed file carries none.
describe("wrangler.jsonc carries no private value", () => {
  const read = (file: string) => readFile(path.join(PACKAGE_DIR, file), "utf8");

  it("names the D1 database id as a placeholder, not a UUID", async () => {
    const config = await read("wrangler.jsonc");
    expect(config).toContain('"database_id": "@@MEMORY_MCP_D1_DATABASE_ID@@"');
    expect(config).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });

  it("deploys and migrates through the rendered config, rendering it first", async () => {
    const scripts = (JSON.parse(await read("package.json")) as { scripts: Record<string, string> }).scripts;
    expect(scripts.deploy).toMatch(/render-wrangler\.ts && wrangler deploy --config wrangler\.deploy\.jsonc$/);
    expect(scripts["db:migrate"]).toMatch(
      /render-wrangler\.ts && wrangler d1 migrations apply DB --remote --config wrangler\.deploy\.jsonc$/,
    );
  });

  it("names the Worker route and zone as placeholders, not literals", async () => {
    const config = await read("wrangler.jsonc");
    expect(config).toContain('"pattern": "@@MEMORY_MCP_WORKER_ROUTE@@"');
    expect(config).toContain('"zone_name": "@@MEMORY_MCP_ZONE_NAME@@"');
  });

  it("ignores the rendered file", async () => {
    expect((await read(".gitignore")).split("\n")).toContain("wrangler.deploy.jsonc");
  });
});

describe("scripts/render-wrangler.ts", () => {
  it("writes the rendered config with mode 600 from the environment, and never prints the value", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "render-wrangler-"));
    try {
      const out = path.join(dir, "wrangler.deploy.jsonc");
      const value = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const { stdout, stderr } = await execFileAsync(
        TSX,
        ["scripts/render-wrangler.ts", "--out", out],
        {
          cwd: PACKAGE_DIR,
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            MEMORY_MCP_D1_DATABASE_ID: value,
            MEMORY_MCP_WORKER_ROUTE: "memory.example.com/*",
            MEMORY_MCP_ZONE_NAME: "example.com",
          },
        },
      );
      const rendered = await readFile(out, "utf8");
      expect(rendered).toContain(`"database_id": "${value}"`);
      expect(rendered).toContain('"pattern": "memory.example.com/*"');
      expect(rendered).toContain('"zone_name": "example.com"');
      expect(rendered).not.toContain("@@");
      expect((await stat(out)).mode & 0o777).toBe(0o600);
      expect(stdout + stderr).not.toContain(value);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("derives the route and zone from the config repo's link registry when the environment lacks them", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "render-wrangler-"));
    try {
      const configDir = path.join(dir, "repos/config");
      const scripts = path.join(configDir, "scripts");
      await mkdir(scripts, { recursive: true });
      await writeFile(
        path.join(scripts, "links.sh"),
        '#!/usr/bin/env bash\ncase "$1" in mcp) echo "https://memory.example.com/mcp" ;; cookie-domain) echo ".example.com" ;; *) exit 2 ;; esac\n',
      );
      const out = path.join(dir, "wrangler.deploy.jsonc");
      const value = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      await execFileAsync(TSX, ["scripts/render-wrangler.ts", "--out", out], {
        cwd: PACKAGE_DIR,
        env: { PATH: process.env.PATH, HOME: dir, MEMORY_MCP_D1_DATABASE_ID: value },
      });
      const rendered = await readFile(out, "utf8");
      expect(rendered).toContain('"pattern": "memory.example.com/*"');
      expect(rendered).toContain('"zone_name": "example.com"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails without writing when a value is missing and Secrets Manager is unreachable", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "render-wrangler-"));
    try {
      const out = path.join(dir, "wrangler.deploy.jsonc");
      await expect(
        execFileAsync(TSX, ["scripts/render-wrangler.ts", "--out", out], {
          cwd: PACKAGE_DIR,
          // A PATH with no bws and no token: the fallback cannot run.
          env: { PATH: process.env.PATH?.split(":").filter((entry) => !entry.endsWith("/.local/bin")).join(":"), HOME: dir },
        }),
      ).rejects.toThrow(/MEMORY_MCP_WORKER_ROUTE|MEMORY_MCP_D1_DATABASE_ID|Secrets Manager/);
      await expect(stat(out)).rejects.toThrow(/ENOENT/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
