// Pure pieces of scripts/render-wrangler.ts (memory-mcp/16): the `@@MEMORY_MCP_<KEY>@@`
// placeholders of wrangler.jsonc, where each value comes from, and how it is written into the
// rendered file. The I/O lives in render-wrangler.ts; anything worth testing lives here.
//
// A placeholder name is both the environment variable and the Bitwarden Secrets Manager key
// (`MEMORY_MCP_D1_DATABASE_ID`, the `<REPO>_<KEY>` layout of the secrets standard). No error
// here ever carries a value.

export type Exec = (file: string, args: string[]) => Promise<string>;

const PLACEHOLDER = /@@([A-Z][A-Z0-9_]*)@@/g;

export function placeholderKeys(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1]))];
}

async function listSecrets(exec: Exec): Promise<Map<string, string[]>> {
  let output: string;
  try {
    output = await exec("bws", ["secret", "list", "--output", "json"]);
  } catch {
    throw new Error("could not read Secrets Manager (is BWS_ACCESS_TOKEN set, and bws on PATH?)");
  }
  let listing: unknown;
  try {
    listing = JSON.parse(output);
  } catch {
    throw new Error("bws secret list did not print JSON");
  }
  const values = new Map<string, string[]>();
  if (Array.isArray(listing)) {
    for (const entry of listing) {
      if (typeof entry?.key === "string" && typeof entry?.value === "string") {
        values.set(entry.key, [...(values.get(entry.key) ?? []), entry.value]);
      }
    }
  }
  return values;
}

export async function resolveValues(
  keys: string[],
  env: Record<string, string | undefined>,
  exec: Exec,
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const missing = keys.filter((key) => {
    const value = env[key];
    if (value) found[key] = value;
    return !value;
  });
  if (missing.length > 0) {
    const secrets = await listSecrets(exec);
    const absent: string[] = [];
    for (const key of missing) {
      const matches = secrets.get(key) ?? [];
      if (matches.length > 1) throw new Error(`the Secrets Manager key ${key} is present more than once`);
      if (matches[0]) found[key] = matches[0];
      else absent.push(key);
    }
    if (absent.length > 0) {
      throw new Error(`no value for: ${absent.join(", ")} (set it in the environment or add the Secrets Manager secret of that name)`);
    }
  }
  for (const key of keys) {
    if (/[\r\n]/.test(found[key])) throw new Error(`the value for ${key} spans more than one line`);
  }
  return found;
}

// The host's Secrets Manager token: the `BWS_ACCESS_TOKEN=...` line of ~/.bws_token, with or without
// `export `, read as text and never run. Mirrors scripts/bws-env.sh, which sources the same file. Returns undefined when the file
// holds no non-empty token; the token itself is never printed or put in an error.
const TOKEN_LINE = /^(?:export\s+)?BWS_ACCESS_TOKEN=/;

export function readBwsTokenFile(text: string): string | undefined {
  const line = text.split("\n").find((candidate) => TOKEN_LINE.test(candidate));
  if (line === undefined) return undefined;
  const value = line.replace(TOKEN_LINE, "").trim().replace(/^(["'])(.*)\1$/, "$2");
  return value.length > 0 ? value : undefined;
}

// The Worker's public route and zone come from the config repo's link registry (scripts/links.sh),
// never from the committed tree: the registry maps the `memory` MCP entry to its URL and the zone
// to its cookie domain. Pure parsing, so the shape is tested without a config checkout.
export const WORKER_ROUTE_KEY = "MEMORY_MCP_WORKER_ROUTE";
export const ZONE_NAME_KEY = "MEMORY_MCP_ZONE_NAME";

export function routeAndZone(mcpUrl: string, cookieDomain: string): { route: string; zone: string } {
  let origin: URL;
  try {
    origin = new URL(mcpUrl);
  } catch {
    throw new Error("the link registry's memory MCP URL is not a URL");
  }
  if (origin.protocol !== "https:") throw new Error("the link registry's memory MCP URL is not https");
  const zone = cookieDomain.trim().replace(/^\./, "");
  if (!zone) throw new Error("the link registry's cookie domain is empty");
  return { route: `${origin.host}/*`, zone };
}

export function renderTemplate(template: string, values: Record<string, string>): string {
  const absent = placeholderKeys(template).filter((key) => !values[key]);
  if (absent.length > 0) throw new Error(`no value for: ${absent.join(", ")}`);
  return template.replace(PLACEHOLDER, (_match, key: string) => JSON.stringify(values[key]).slice(1, -1));
}
