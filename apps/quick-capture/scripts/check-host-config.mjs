#!/usr/bin/env node
// Validate the deploy host's quick-capture config before deploy.sh syncs dist/ (agent-memory#6).
// Never prints any value from the host .env file.
//
// Usage:
//   node scripts/check-host-config.mjs --env <path> --placeholder-links <path> [--default-icons <dir>]
//   node scripts/check-host-config.mjs --env <path> --placeholder-links-b64 <b64> [--has-default-icons]
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const REQUIRED_ICON_FILES = ["apple-touch-icon.png", "icon-192.png", "icon-512.png"];
const VALID_BUCKETS = new Set(["internal", "external", "api", "mcp", "tailnet"]);
const VALID_STATUSES = new Set(["live", "planned", "redirect", "retired"]);

function parseArgs(argv) {
  const opts = {
    envPath: "",
    placeholderLinksPath: "",
    placeholderLinksB64: "",
    defaultIconsDir: "",
    hasDefaultIcons: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--env" && i + 1 < argv.length) {
      opts.envPath = argv[++i];
    } else if (arg === "--placeholder-links" && i + 1 < argv.length) {
      opts.placeholderLinksPath = argv[++i];
    } else if (arg === "--placeholder-links-b64" && i + 1 < argv.length) {
      opts.placeholderLinksB64 = argv[++i];
    } else if (arg === "--default-icons" && i + 1 < argv.length) {
      opts.defaultIconsDir = argv[++i];
    } else if (arg === "--has-default-icons") {
      opts.hasDefaultIcons = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!opts.envPath) throw new Error("--env is required");
  if (!opts.placeholderLinksPath && !opts.placeholderLinksB64) {
    throw new Error("--placeholder-links or --placeholder-links-b64 is required");
  }
  return opts;
}

function parseEnvFile(text) {
  const vars = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq === -1) continue;
    const key = stripped.slice(0, eq).trim();
    if (!key) continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    vars.set(key, value);
  }
  return vars;
}

function missingIconFiles(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return ["(directory missing)"];
  }
  const missing = [];
  for (const file of REQUIRED_ICON_FILES) {
    const full = join(dir, file);
    if (!existsSync(full)) {
      missing.push(file);
      continue;
    }
    const stat = statSync(full);
    if (!stat.isFile() || stat.size === 0) missing.push(file);
  }
  return missing;
}

function loadPlaceholder(opts) {
  const raw = opts.placeholderLinksB64
    ? Buffer.from(opts.placeholderLinksB64, "base64").toString("utf8")
    : readFileSync(opts.placeholderLinksPath, "utf8");
  const parsed = JSON.parse(raw);
  const memoryEntry = Array.isArray(parsed.entries)
    ? parsed.entries.find((entry) => entry && entry.id === "memory")
    : undefined;
  return {
    domain: typeof parsed.domain === "string" ? parsed.domain : "",
    cookieDomain: typeof parsed.cookieDomain === "string" ? parsed.cookieDomain : "",
    tailnetHost: typeof parsed.tailnetHost === "string" ? parsed.tailnetHost : "",
    memoryHost: memoryEntry && typeof memoryEntry.host === "string" ? memoryEntry.host : "",
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const placeholder = loadPlaceholder(opts);
  const errors = [];

  if (!existsSync(opts.envPath) || !statSync(opts.envPath).isFile()) {
    console.error(`host-config: FAIL: host .env not found at ${opts.envPath}`);
    process.exit(1);
  }

  const envVars = parseEnvFile(readFileSync(opts.envPath, "utf8"));

  // 1. CURATED_REPOS
  const rawRepos = (envVars.get("CURATED_REPOS") ?? "").trim();
  let repoCount = 0;
  if (!rawRepos) {
    errors.push("CURATED_REPOS is missing or empty in host .env");
  } else {
    const items = rawRepos.split(",").map((part) => part.trim());
    const invalid = [];
    const realRepos = new Set();
    for (const item of items) {
      if (!item || !REPO_PATTERN.test(item)) {
        invalid.push(item || "(empty)");
      } else if (item !== "none") {
        realRepos.add(item);
      }
    }
    if (invalid.length > 0) {
      errors.push(`CURATED_REPOS has invalid repo entry count=${invalid.length}`);
    } else if (realRepos.size === 0) {
      errors.push('CURATED_REPOS must include at least one repo besides "none"');
    } else {
      repoCount = realRepos.size;
    }
  }

  // 2. LINKS_JSON
  const linksPath = (envVars.get("LINKS_JSON") ?? "").trim();
  let switcherCount = 0;
  if (!linksPath) {
    errors.push("LINKS_JSON is missing or empty in host .env");
  } else if (!existsSync(linksPath) || !statSync(linksPath).isFile()) {
    errors.push(`LINKS_JSON file not found: ${linksPath}`);
  } else {
    let links;
    try {
      links = JSON.parse(readFileSync(linksPath, "utf8"));
    } catch (err) {
      errors.push(`LINKS_JSON is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (links && typeof links === "object" && !Array.isArray(links)) {
      if (typeof links.revision !== "number" || !Number.isFinite(links.revision)) {
        errors.push("LINKS_JSON: revision must be a finite number");
      }
      if (typeof links.domain !== "string" || links.domain.trim() === "") {
        errors.push("LINKS_JSON: domain must be a non-empty string");
      } else if (links.domain === placeholder.domain) {
        errors.push("LINKS_JSON: domain still holds the placeholder value");
      }
      if (
        typeof links.cookieDomain !== "string" ||
        !links.cookieDomain.startsWith(".") ||
        links.cookieDomain.length < 3
      ) {
        errors.push('LINKS_JSON: cookieDomain must start with "."');
      } else if (links.cookieDomain === placeholder.cookieDomain) {
        errors.push("LINKS_JSON: cookieDomain still holds the placeholder value");
      }
      if (typeof links.tailnetHost !== "string" || links.tailnetHost.trim() === "") {
        errors.push("LINKS_JSON: tailnetHost must be a non-empty string");
      } else if (links.tailnetHost === placeholder.tailnetHost) {
        errors.push("LINKS_JSON: tailnetHost still holds the placeholder value");
      }
      if (!Array.isArray(links.entries) || links.entries.length === 0) {
        errors.push("LINKS_JSON: entries must be a non-empty array");
      } else {
        for (let i = 0; i < links.entries.length; i += 1) {
          const entry = links.entries[i];
          if (
            !entry ||
            typeof entry !== "object" ||
            typeof entry.id !== "string" ||
            typeof entry.name !== "string" ||
            !VALID_BUCKETS.has(entry.bucket) ||
            !VALID_STATUSES.has(entry.status) ||
            typeof entry.switcher !== "boolean" ||
            !Array.isArray(entry.routes)
          ) {
            errors.push(`LINKS_JSON: entries[${i}] is malformed`);
          }
        }
        const memory = links.entries.find(
          (entry) => entry && entry.id === "memory" && entry.bucket === "mcp" && entry.status === "live",
        );
        if (!memory || typeof memory.host !== "string" || memory.host.trim() === "") {
          errors.push("LINKS_JSON: missing live mcp entry for memory");
        } else if (memory.host === placeholder.memoryHost) {
          errors.push("LINKS_JSON: memory entry still holds the placeholder host");
        }
        const switchers = links.entries.filter(
          (entry) =>
            entry &&
            entry.switcher === true &&
            entry.status === "live" &&
            (entry.bucket === "internal" || entry.bucket === "external") &&
            typeof entry.host === "string" &&
            entry.host.trim() !== "",
        );
        if (switchers.length === 0) {
          errors.push("LINKS_JSON: must contain at least one live switcher app entry");
        } else {
          switcherCount = switchers.length;
        }
      }
    } else if (links !== undefined) {
      errors.push("LINKS_JSON must be a JSON object");
    }
  }

  // 3. Icons (optional ICONS_DIR override, else default icons in web/public/icons)
  const iconsDir = (envVars.get("ICONS_DIR") ?? "").trim();
  let iconSource = "default";
  if (iconsDir) {
    iconSource = "host";
    const missing = missingIconFiles(iconsDir);
    if (missing.length > 0) {
      errors.push(`ICONS_DIR (${iconsDir}) is missing required icon file(s): ${missing.join(", ")}`);
    }
  } else if (opts.defaultIconsDir) {
    const missing = missingIconFiles(opts.defaultIconsDir);
    if (missing.length > 0) {
      errors.push(`default icons directory is missing required icon file(s): ${missing.join(", ")}`);
    }
  } else if (!opts.hasDefaultIcons) {
    errors.push("ICONS_DIR is unset and no default icons were found");
  }

  if (errors.length > 0) {
    console.error("host-config: FAIL:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(`host-config: ok (repos=${repoCount}, switcher_apps=${switcherCount}, icons=${iconSource})`);
}

main();
