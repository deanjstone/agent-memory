// ADR-006: the guard that decides whether the reconciler may delete a mirror
// file. It hashes the memory's body — the text below the frontmatter, as split
// by readFrontmatter (utils/frontmatter.ts) — and never the whole file. A file
// with no frontmatter is all body: that is a hand-created page rather than one
// this write path produced, and it hashes as what it literally contains.
//
// Frontmatter is excluded deliberately. context#149 found a writer, still
// unlocated, retro-stamping frontmatter across the vault. A whole-file hash
// would let it convert memories into permanent refusals that look identical to
// a real human edit, so every one would need investigating and none would be
// actionable.
//
// Uses WebCrypto rather than node:crypto so the same implementation runs in
// workerd (where d1.ts stamps the hash on upsert) and in Node (where the mirror
// checks it against disk). Both expose `crypto.subtle` globally.

// Trimmed before hashing: writeContextMirror writes `content.trim() + "\n"` as
// the file body, so a row's content and the body it produced differ by
// surrounding whitespace alone. Without this, every row would mismatch its own
// mirror file.
export async function hashMemoryBody(body: string): Promise<string> {
  const bytes = new TextEncoder().encode(body.trim());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
