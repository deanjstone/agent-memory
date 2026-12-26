export const VAULTS = ["cortex", "context"] as const;
export type Vault = (typeof VAULTS)[number];

// Accepted vault values that name a stored vault. `cairn` is the new name for the context vault
// (context/433, expand phase): it is stored as `context`, so existing rows and readers are unchanged.
export const VAULT_ALIASES: ReadonlyMap<string, Vault> = new Map([["cairn", "context"]]);
export const ACCEPTED_VAULT_NAMES: readonly string[] = [...VAULTS, ...VAULT_ALIASES.keys()];

// A cortex note carries capture_type in its frontmatter for the sorter. A context capture
// is a memory (memory-mcp.ts): candidate_type is its memory type, anything else a question.
export const CAPTURE_TYPES = ["idea", "task", "bug", "memory"] as const;
export type CaptureType = (typeof CAPTURE_TYPES)[number];

// The CONTEXT memory v2 type enum (context#204).
export const MEMORY_TYPES = [
  "fact",
  "preference",
  "pattern",
  "decision",
  "tension",
  "question",
  "methodology",
  "reference",
] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface CaptureInput {
  title: string;
  body: string;
  capture_type: CaptureType;
  candidate_type?: MemoryType;
  vault: Vault;
  repo?: string;
}

export interface CaptureFile {
  filename: string;
  content: string;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

export function localDateString(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localOffset(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function localIso(date: Date): string {
  return `${localDateString(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${localOffset(date)}`;
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function buildCaptureFile(input: CaptureInput, now: Date, sequence: number): CaptureFile {
  const repoSegment = input.repo ? slugify(input.repo) : "general";
  const seq = String(sequence).padStart(3, "0");
  const filename = `${localDateString(now)}_capture-${seq}_${input.capture_type}_${repoSegment}_${slugify(input.title)}.md`;

  const frontMatter = [
    "type: Capture",
    // A JSON string is a valid YAML double-quoted scalar, so quotes in the title survive.
    `title: ${JSON.stringify(input.title)}`,
    `capture_type: ${input.capture_type}`,
    ...(input.candidate_type ? [`candidate_type: ${input.candidate_type}`] : []),
    "source: quick-capture",
    `vault: ${input.vault}`,
    ...(input.repo ? [`repo: ${input.repo}`] : []),
    `created: ${localIso(now)}`,
    "status: new",
  ];

  const content = ["---", ...frontMatter, "---", "", input.body, ""].join("\n");

  return { filename, content };
}
