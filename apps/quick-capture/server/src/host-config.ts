import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { REGISTRY as PLACEHOLDER_REGISTRY } from "./lib/links.js";
import {
  createLinks,
  type Bucket,
  type LinkEntry,
  type LinkOptions,
  type LinkRegistry,
  type Status,
} from "./lib/links-core.js";

const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const VALID_BUCKETS = new Set<Bucket>(["internal", "external", "api", "mcp", "tailnet"]);
const VALID_STATUSES = new Set<Status>(["live", "planned", "redirect", "retired"]);

export const REQUIRED_ICON_FILES = [
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
] as const;

export interface HostConfigEnv {
  readonly CURATED_REPOS?: string;
  readonly LINKS_JSON?: string;
  readonly ICONS_DIR?: string;
}

export interface LinksApi {
  readonly appUrl: (id: string, options?: LinkOptions) => string;
  readonly mcpUrl: (id: "memory", options?: LinkOptions) => string;
  readonly COOKIE_DOMAIN: string;
}

export interface LoadedLinksRegistry {
  readonly registry: LinkRegistry;
  readonly links: LinksApi;
  readonly isHostConfig: boolean;
}

export interface HostConfig {
  readonly curatedRepos: readonly string[];
  readonly linksRegistry: LinkRegistry;
  readonly links: LinksApi;
  readonly clientLinks: LinkRegistry | undefined;
  readonly iconsDir: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCuratedRepos(raw?: string): string[] {
  if (raw === undefined || raw.trim() === "") {
    return ["none"];
  }

  const parts = raw.split(",");
  const seen = new Set<string>(["none"]);
  const repos: string[] = ["none"];

  for (const part of parts) {
    const name = part.trim();
    if (!name) {
      throw new Error("CURATED_REPOS contains an empty entry");
    }
    if (!REPO_PATTERN.test(name)) {
      throw new Error(`CURATED_REPOS contains an invalid repo name: ${JSON.stringify(name)}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      repos.push(name);
    }
  }

  return repos;
}

function parseLinkEntry(raw: unknown, index: number, sourceLabel: string): LinkEntry {
  if (!isRecord(raw)) {
    throw new Error(`${sourceLabel}: entries[${index}] must be an object`);
  }
  const { id, name, description, bucket, status, host, path, port, redirect, switcher, routes } =
    raw;
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error(`${sourceLabel}: entries[${index}].id must be a non-empty string`);
  }
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${sourceLabel}: entries[${index}].name must be a non-empty string`);
  }
  if (typeof bucket !== "string" || !VALID_BUCKETS.has(bucket as Bucket)) {
    throw new Error(`${sourceLabel}: entries[${index}].bucket is invalid`);
  }
  if (typeof status !== "string" || !VALID_STATUSES.has(status as Status)) {
    throw new Error(`${sourceLabel}: entries[${index}].status is invalid`);
  }
  if (typeof switcher !== "boolean") {
    throw new Error(`${sourceLabel}: entries[${index}].switcher must be a boolean`);
  }
  if (!Array.isArray(routes) || !routes.every((route) => typeof route === "string")) {
    throw new Error(`${sourceLabel}: entries[${index}].routes must be an array of strings`);
  }
  if (description !== undefined && typeof description !== "string") {
    throw new Error(`${sourceLabel}: entries[${index}].description must be a string`);
  }
  if (host !== undefined && typeof host !== "string") {
    throw new Error(`${sourceLabel}: entries[${index}].host must be a string`);
  }
  if (path !== undefined && typeof path !== "string") {
    throw new Error(`${sourceLabel}: entries[${index}].path must be a string`);
  }
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port))) {
    throw new Error(`${sourceLabel}: entries[${index}].port must be an integer`);
  }
  if (redirect !== undefined && typeof redirect !== "string") {
    throw new Error(`${sourceLabel}: entries[${index}].redirect must be a string`);
  }

  return {
    id,
    name,
    description,
    bucket: bucket as Bucket,
    status: status as Status,
    host,
    path,
    port,
    redirect,
    switcher,
    routes,
  };
}

export function parseLinksRegistry(raw: unknown, sourceLabel: string): LinkRegistry {
  if (!isRecord(raw)) {
    throw new Error(`${sourceLabel}: links registry must be a JSON object`);
  }
  const { revision, domain, cookieDomain, tailnetHost, entries } = raw;
  if (typeof revision !== "number" || !Number.isFinite(revision)) {
    throw new Error(`${sourceLabel}: revision must be a finite number`);
  }
  if (typeof domain !== "string" || domain.trim() === "") {
    throw new Error(`${sourceLabel}: domain must be a non-empty string`);
  }
  if (
    typeof cookieDomain !== "string" ||
    !cookieDomain.startsWith(".") ||
    cookieDomain.length < 3
  ) {
    throw new Error(`${sourceLabel}: cookieDomain must start with "." (e.g. ".example.test")`);
  }
  if (typeof tailnetHost !== "string") {
    throw new Error(`${sourceLabel}: tailnetHost must be a string`);
  }
  if (!Array.isArray(entries)) {
    throw new Error(`${sourceLabel}: entries must be an array`);
  }

  const parsedEntries = entries.map((entry, index) => parseLinkEntry(entry, index, sourceLabel));
  const registry: LinkRegistry = {
    revision,
    domain,
    cookieDomain,
    tailnetHost,
    entries: parsedEntries,
  };

  // Validate that required endpoints and switcher entries resolve cleanly.
  const links = createLinks(registry);
  links.mcpUrl("memory");
  for (const entry of parsedEntries) {
    if (entry.switcher && entry.status === "live") {
      if (!entry.host || entry.host.trim() === "") {
        throw new Error(`${sourceLabel}: live switcher entry ${entry.id} must have a host`);
      }
      links.appUrl(entry.id);
    }
  }

  return registry;
}

export function loadLinksRegistry(linksJsonPath?: string): LoadedLinksRegistry {
  if (linksJsonPath === undefined || linksJsonPath.trim() === "") {
    const registry: LinkRegistry = PLACEHOLDER_REGISTRY;
    return {
      registry,
      links: createLinks(registry),
      isHostConfig: false,
    };
  }

  const filePath = linksJsonPath.trim();
  if (!existsSync(filePath)) {
    throw new Error(`LINKS_JSON file not found: ${filePath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`LINKS_JSON could not be parsed (${filePath}): ${(err as Error).message}`);
  }

  const registry = parseLinksRegistry(parsed, `LINKS_JSON (${filePath})`);
  return {
    registry,
    links: createLinks(registry),
    isHostConfig: true,
  };
}

export function resolveIconsDir(iconsDir?: string): string | undefined {
  if (iconsDir === undefined || iconsDir.trim() === "") {
    return undefined;
  }

  const dir = iconsDir.trim();
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`ICONS_DIR is not an existing directory: ${dir}`);
  }

  const missing: string[] = [];
  for (const file of REQUIRED_ICON_FILES) {
    const filePath = join(dir, file);
    if (!existsSync(filePath)) {
      missing.push(file);
      continue;
    }
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      missing.push(file);
    }
  }
  if (missing.length > 0) {
    throw new Error(`ICONS_DIR (${dir}) is missing required non-empty icon file(s): ${missing.join(", ")}`);
  }

  return dir;
}

export function extractClientLinks(registry: LinkRegistry): LinkRegistry {
  return {
    revision: registry.revision,
    domain: registry.domain,
    cookieDomain: registry.cookieDomain,
    tailnetHost: "",
    entries: registry.entries.filter((entry) => entry.switcher && entry.status === "live"),
  };
}

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function injectClientLinks(html: string, registry: LinkRegistry): string {
  const clientLinks = extractClientLinks(registry);
  const script = `<script>window.__QUICK_CAPTURE_LINKS__=${serializeForInlineScript(clientLinks)};</script>`;
  const closeHeadIndex = html.indexOf("</head>");
  if (closeHeadIndex === -1) {
    throw new Error("index.html is missing </head> for host links injection");
  }
  return `${html.slice(0, closeHeadIndex)}    ${script}\n  ${html.slice(closeHeadIndex)}`;
}

export function loadHostConfig(env: HostConfigEnv): HostConfig {
  const curatedRepos = parseCuratedRepos(env.CURATED_REPOS);
  const loadedLinks = loadLinksRegistry(env.LINKS_JSON);
  const iconsDir = resolveIconsDir(env.ICONS_DIR);

  return {
    curatedRepos,
    linksRegistry: loadedLinks.registry,
    links: loadedLinks.links,
    clientLinks: loadedLinks.isHostConfig ? loadedLinks.registry : undefined,
    iconsDir,
  };
}
