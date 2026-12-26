// Shapes of real credentials, not words about them (argus#813). Each pattern is
// anchored on a vendor prefix or a structural marker, so prose like "never paste
// the SUPABASE_SERVICE_ROLE_KEY" does not match. The list mirrors argus-config's
// hooks/secret-patterns.sh, the set both of its publish gates share; keep the two
// in step when one gains a shape.
const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /gh[pousr]_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{30,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /sk-(?:proj-)?[A-Za-z0-9]{32,}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(?:api[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["']?[A-Za-z0-9/+_.-]{16,}/i,
];

export function containsSecretShape(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text));
}
