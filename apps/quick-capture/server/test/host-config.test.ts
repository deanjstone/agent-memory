import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import {
  REQUIRED_ICON_FILES,
  extractClientLinks,
  injectClientLinks,
  loadHostConfig,
  loadLinksRegistry,
  parseCuratedRepos,
  resolveIconsDir,
} from "../src/host-config.js";
import type { LinkRegistry } from "../src/lib/links-core.js";
import { memoryMcpUrl } from "../src/memory-mcp.js";
import { createReposRouter } from "../src/routes/repos.js";
import { createWebAssetsRouter } from "../src/web-assets.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const INVENTED_LINKS: LinkRegistry = {
  revision: 6,
  domain: "acme.test",
  cookieDomain: ".acme.test",
  tailnetHost: "box.acme.invalid",
  entries: [
    {
      id: "memory",
      name: "Memory MCP",
      description: "Invented memory endpoint",
      bucket: "mcp",
      status: "live",
      host: "memory.acme.test",
      path: "/mcp",
      switcher: false,
      routes: [],
    },
    {
      id: "notes",
      name: "Notes",
      description: "Invented notes app",
      bucket: "internal",
      status: "live",
      host: "notes.acme.test",
      path: "/",
      switcher: true,
      routes: [],
    },
    {
      id: "old-app",
      name: "Old App",
      description: "Retired app should not appear",
      bucket: "internal",
      status: "retired",
      host: "old.acme.test",
      path: "/",
      switcher: true,
      routes: [],
    },
  ],
};

function writeLinksFile(dir: string, data: unknown): string {
  const filePath = join(dir, "links.json");
  writeFileSync(filePath, JSON.stringify(data), "utf8");
  return filePath;
}

function writeIconFiles(dir: string, prefix: string): void {
  mkdirSync(dir, { recursive: true });
  for (const name of REQUIRED_ICON_FILES) {
    writeFileSync(join(dir, name), Buffer.from(`${prefix}:${name}`));
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseCuratedRepos", () => {
  it("falls back to placeholder ['none'] when unset or blank", () => {
    expect(parseCuratedRepos(undefined)).toEqual(["none"]);
    expect(parseCuratedRepos("")).toEqual(["none"]);
    expect(parseCuratedRepos("   ")).toEqual(["none"]);
  });

  it("parses comma-separated repo names with none always first and deduplicated", () => {
    expect(parseCuratedRepos("alpha, beta , gamma")).toEqual(["none", "alpha", "beta", "gamma"]);
    expect(parseCuratedRepos("beta,none,alpha,beta")).toEqual(["none", "beta", "alpha"]);
  });

  it("rejects empty items and invalid repo names", () => {
    expect(() => parseCuratedRepos("alpha,,beta")).toThrow(/CURATED_REPOS/);
    expect(() => parseCuratedRepos("alpha,")).toThrow(/CURATED_REPOS/);
    expect(() => parseCuratedRepos("bad/repo")).toThrow(/CURATED_REPOS/);
    expect(() => parseCuratedRepos("bad repo")).toThrow(/CURATED_REPOS/);
    expect(() => parseCuratedRepos("a".repeat(101))).toThrow(/CURATED_REPOS/);
  });
});

describe("loadLinksRegistry", () => {
  it("falls back to placeholder registry when LINKS_JSON is unset", () => {
    const loaded = loadLinksRegistry(undefined);
    expect(loaded.isHostConfig).toBe(false);
    expect(loaded.registry.cookieDomain).toBe(".example.com");
  });

  it("loads and validates an invented host links registry", () => {
    const dir = makeTempDir("qc-links-");
    const linksPath = writeLinksFile(dir, INVENTED_LINKS);

    const loaded = loadLinksRegistry(linksPath);

    expect(loaded.isHostConfig).toBe(true);
    expect(loaded.registry.cookieDomain).toBe(".acme.test");
    expect(loaded.links.mcpUrl("memory")).toBe("https://memory.acme.test/mcp");
    expect(memoryMcpUrl(undefined, loaded.links)).toBe("https://memory.acme.test/mcp");
    expect(memoryMcpUrl("http://localhost:8787", loaded.links)).toBe("http://localhost:8787/mcp");
  });

  it("rejects missing files, invalid JSON, bad cookieDomain, or missing memory entry", () => {
    const dir = makeTempDir("qc-links-bad-");
    expect(() => loadLinksRegistry(join(dir, "missing.json"))).toThrow(/LINKS_JSON/);

    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{not json", "utf8");
    expect(() => loadLinksRegistry(badJson)).toThrow(/LINKS_JSON/);

    const noDotCookie = writeLinksFile(dir, { ...INVENTED_LINKS, cookieDomain: "acme.test" });
    expect(() => loadLinksRegistry(noDotCookie)).toThrow(/cookieDomain/);

    const noMemory = writeLinksFile(dir, {
      ...INVENTED_LINKS,
      entries: INVENTED_LINKS.entries.filter((entry) => entry.id !== "memory"),
    });
    expect(() => loadLinksRegistry(noMemory)).toThrow(/memory/);
  });
});

describe("extractClientLinks and injectClientLinks", () => {
  it("keeps only live switcher entries and strips tailnetHost", () => {
    const client = extractClientLinks(INVENTED_LINKS);
    expect(client.cookieDomain).toBe(".acme.test");
    expect(client.tailnetHost).toBe("");
    expect(client.entries.map((entry) => entry.id)).toEqual(["notes"]);
  });

  it("injects window.__QUICK_CAPTURE_LINKS__ before </head> and escapes closing script tags", () => {
    const malicious: LinkRegistry = {
      ...INVENTED_LINKS,
      entries: [
        {
          ...INVENTED_LINKS.entries[1],
          name: "Notes </script><script>alert(1)</script>",
        },
      ],
    };
    const html = "<!doctype html><html><head><title>QC</title></head><body></body></html>";
    const injected = injectClientLinks(html, malicious);

    expect(injected).toContain("window.__QUICK_CAPTURE_LINKS__=");
    expect(injected).not.toContain("</script><script>alert(1)");
    expect(injected).toContain("\\u003c/script\\u003e");
    expect(injected.indexOf("window.__QUICK_CAPTURE_LINKS__=")).toBeLessThan(
      injected.indexOf("</head>"),
    );
  });
});

describe("resolveIconsDir", () => {
  it("returns undefined when unset", () => {
    expect(resolveIconsDir(undefined)).toBeUndefined();
    expect(resolveIconsDir("")).toBeUndefined();
  });

  it("accepts a directory containing all required non-empty icon files", () => {
    const dir = makeTempDir("qc-icons-");
    writeIconFiles(dir, "host-icon");
    expect(resolveIconsDir(dir)).toBe(dir);
  });

  it("rejects a missing directory, missing icon file, or empty icon file", () => {
    const dir = makeTempDir("qc-icons-bad-");
    expect(() => resolveIconsDir(join(dir, "missing"))).toThrow(/ICONS_DIR/);

    const partial = join(dir, "partial");
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, "icon-192.png"), Buffer.from("ok"));
    expect(() => resolveIconsDir(partial)).toThrow(/icon-512\.png/);

    const empty = join(dir, "empty");
    writeIconFiles(empty, "ok");
    writeFileSync(join(empty, "apple-touch-icon.png"), Buffer.alloc(0));
    expect(() => resolveIconsDir(empty)).toThrow(/apple-touch-icon\.png/);
  });
});

describe("host config HTTP wiring", () => {
  it("serves host repo list, host icons over defaults, and injected host links in index.html", async () => {
    const dir = makeTempDir("qc-e2e-");
    const webDistDir = join(dir, "web-dist");
    const iconsDir = join(dir, "host-icons");
    const linksPath = writeLinksFile(dir, INVENTED_LINKS);

    mkdirSync(webDistDir, { recursive: true });
    writeFileSync(
      join(webDistDir, "index.html"),
      "<!doctype html><html><head><title>Quick Capture</title></head><body><div id='app'></div></body></html>",
      "utf8",
    );
    writeIconFiles(join(webDistDir, "icons"), "default-icon");
    writeIconFiles(iconsDir, "host-icon");

    const hostConfig = loadHostConfig({
      CURATED_REPOS: "alpha,beta",
      LINKS_JSON: linksPath,
      ICONS_DIR: iconsDir,
    });

    const app = express();
    app.use("/api", createReposRouter(hostConfig.curatedRepos));
    app.use(
      createWebAssetsRouter({
        webDistDir,
        iconsDir: hostConfig.iconsDir,
        clientLinks: hostConfig.clientLinks,
      }),
    );

    const reposRes = await request(app).get("/api/repos");
    expect(reposRes.status).toBe(200);
    expect(reposRes.body.repos).toEqual(["none", "alpha", "beta"]);

    for (const file of REQUIRED_ICON_FILES) {
      const iconRes = await request(app).get(`/icons/${file}`);
      expect(iconRes.status).toBe(200);
      expect(Buffer.from(iconRes.body).toString("utf8")).toBe(`host-icon:${file}`);
    }

    const indexRes = await request(app).get("/");
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers["cache-control"]).toBe("no-cache");
    expect(indexRes.text).toContain("window.__QUICK_CAPTURE_LINKS__=");
    expect(indexRes.text).toContain(".acme.test");
    expect(indexRes.text).toContain("notes.acme.test");
    expect(indexRes.text).not.toContain("box.acme.invalid");
  });

  it("runs on placeholders with no host config", async () => {
    const dir = makeTempDir("qc-default-");
    const webDistDir = join(dir, "web-dist");
    mkdirSync(webDistDir, { recursive: true });
    const rawHtml =
      "<!doctype html><html><head><title>Quick Capture</title></head><body><div id='app'></div></body></html>";
    writeFileSync(join(webDistDir, "index.html"), rawHtml, "utf8");
    writeIconFiles(join(webDistDir, "icons"), "default-icon");

    const hostConfig = loadHostConfig({});

    const app = express();
    app.use("/api", createReposRouter(hostConfig.curatedRepos));
    app.use(
      createWebAssetsRouter({
        webDistDir,
        iconsDir: hostConfig.iconsDir,
        clientLinks: hostConfig.clientLinks,
      }),
    );

    const reposRes = await request(app).get("/api/repos");
    expect(reposRes.status).toBe(200);
    expect(reposRes.body.repos).toEqual(["none"]);

    const iconRes = await request(app).get("/icons/icon-192.png");
    expect(iconRes.status).toBe(200);
    expect(Buffer.from(iconRes.body).toString("utf8")).toBe("default-icon:icon-192.png");

    const indexRes = await request(app).get("/");
    expect(indexRes.status).toBe(200);
    expect(indexRes.text).toBe(rawHtml);
  });
});
