// The mirror file name a (type, key) pair derives to. Kept free of node imports
// so tools/memory.ts, which also runs in the Worker, can check two live keys for
// a shared file name before memory_forget deletes one (argus#376).
//
// This file must import nothing. tsconfig.shared.json also compiles it beside
// the runtime scripts, so sync-files-to-supabase matches pages to rows by the
// mirror's own rule rather than a copy of it (argus#747). Hence the prefix list
// below rather than an import of src/constants.ts; test/node/mirrorFileName.test.ts
// pins it to MEMORY_TYPE_VALUES and LEGACY_MEMORY_TYPE_VALUES.

function slugify(key: string): string {
  const last = key.split("/").filter(Boolean).pop() ?? key;
  return last
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// Every prefix a slug may already carry: the v2 types plus the retired v1 ones
// (context#213). A pre-v2 key such as `feedback_audit_x` re-typed as `fact`
// must mirror to `fact_audit_x.md`, not `fact_feedback_audit_x.md`. The legacy
// list is used here only to recognise a prefix — never to accept a type.
export const KNOWN_TYPE_PREFIX_VALUES = [
  "fact",
  "preference",
  "pattern",
  "decision",
  "tension",
  "question",
  "methodology",
  "reference",
  "user",
  "feedback",
  "project",
] as const;

const KNOWN_TYPE_PREFIXES = KNOWN_TYPE_PREFIX_VALUES.map((t) => `${t}_`);

// Lossy by design: `-` and `_` both become `_`, so `reference-example` and
// `reference_example` derive the same file. Callers that delete must allow for it.
// `type` is a string rather than MemoryType only because importing the union
// would break the rule above; callers pass a validated MemoryType.
export function mirrorFileNameFor(type: string, key: string): string {
  const slug = slugify(key);
  const existing = KNOWN_TYPE_PREFIXES.find((prefix) => slug.startsWith(prefix) && slug.length > prefix.length);
  const bare = existing ? slug.slice(existing.length) : slug;
  return `${type}_${bare}.md`;
}
