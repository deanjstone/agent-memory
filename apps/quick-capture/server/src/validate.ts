import {
  ACCEPTED_VAULT_NAMES,
  CAPTURE_TYPES,
  MEMORY_TYPES,
  VAULT_ALIASES,
  VAULTS,
  type CaptureInput,
  type Vault,
} from "./capture.js";

export type ParseResult = { ok: true; input: CaptureInput } | { ok: false; error: string };

const MAX_TITLE_LENGTH = 200;
// A vault: context capture becomes one memory, and memory-mcp caps a memory at 10,000
// characters; this leaves room for the footer the server appends (memory-mcp.ts).
const MAX_CONTEXT_BODY_LENGTH = 9_500;
// A bare GitHub repo name: it lands in the filename, the front matter, and the
// repo tag and footer of a context memory.
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
// Sentinels the web UI and older clients send to mean "not repo-specific".
const NO_REPO_VALUES = new Set(["none", "general"]);

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

export function parseCaptureInput(raw: unknown): ParseResult {
  const fields = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const { body, capture_type, candidate_type, vault: rawVault, repo: rawRepo } = fields;
  const title = typeof fields.title === "string" ? fields.title.replace(/\s+/g, " ").trim() : "";

  if (!title || typeof body !== "string" || !body.trim() || isBlank(capture_type)) {
    return { ok: false, error: "title, body, and capture_type are required" };
  }
  if (title.length > MAX_TITLE_LENGTH) {
    return { ok: false, error: `title must be ${MAX_TITLE_LENGTH} characters or fewer` };
  }
  if (!includes(CAPTURE_TYPES, capture_type)) {
    return { ok: false, error: `capture_type must be one of ${CAPTURE_TYPES.join(", ")}` };
  }

  // Clients that predate the vault picker send no vault; they always meant cortex.
  const requestedVault = isBlank(rawVault) ? "cortex" : rawVault;
  const vault: Vault | undefined =
    typeof requestedVault === "string" && VAULT_ALIASES.has(requestedVault)
      ? VAULT_ALIASES.get(requestedVault)
      : includes(VAULTS, requestedVault) ? requestedVault : undefined;
  if (vault === undefined) {
    return { ok: false, error: `vault must be one of ${ACCEPTED_VAULT_NAMES.join(", ")}` };
  }

  if (vault === "context" && body.length > MAX_CONTEXT_BODY_LENGTH) {
    return { ok: false, error: `body must be ${MAX_CONTEXT_BODY_LENGTH} characters or fewer for vault context` };
  }

  const input: CaptureInput = { title, body, capture_type, vault };

  if (capture_type === "memory") {
    if (isBlank(candidate_type)) {
      return { ok: false, error: "candidate_type is required for memory captures" };
    }
    if (!includes(MEMORY_TYPES, candidate_type)) {
      return { ok: false, error: `candidate_type must be one of ${MEMORY_TYPES.join(", ")}` };
    }
    // A memory capture is stored through the context vault's memory path; a cortex note would misfile it.
    if (vault !== "context") {
      return { ok: false, error: "memory captures must use vault context" };
    }
    input.candidate_type = candidate_type;
  } else if (!isBlank(candidate_type)) {
    return { ok: false, error: "candidate_type is only valid for memory captures" };
  }

  if (!isBlank(rawRepo) && !NO_REPO_VALUES.has(rawRepo as string)) {
    if (typeof rawRepo !== "string" || !REPO_PATTERN.test(rawRepo)) {
      return { ok: false, error: "repo must be a bare repo name (letters, digits, . _ -)" };
    }
    input.repo = rawRepo;
  }

  return { ok: true, input };
}
