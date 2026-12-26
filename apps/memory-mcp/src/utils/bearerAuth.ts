// Vendored from deanjstone/argus packages/bearer-auth (argus/1071, map
// argus-config/1134: a shared package under about 50 lines is copied into each
// consumer, with a test pinning its behaviour: test/node/bearerAuth.test.ts).
// Typed here because this package's own tsc compiles it; argus kept it as plain
// JS with a .d.ts only so a `link:` consumer could load it.

const encoder = new TextEncoder();

// Both sides are hashed first so the byte compare runs over equal-length
// inputs and leaks neither content nor length. crypto.subtle is on Workers
// and on Node alike; the Workers-only subtle.timingSafeEqual is not used so
// the same code runs in both.
/** Constant-time string equality; both inputs are hashed so length does not leak. */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const leftBytes = new Uint8Array(left);
  const rightBytes = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) {
    difference |= leftBytes[index] ^ rightBytes[index];
  }
  return difference === 0;
}

/**
 * True only when `header` is exactly `Bearer <secret>`. False when the secret is
 * unset or empty: a service whose secret was never provisioned must refuse
 * everything rather than match `Bearer undefined`.
 */
export async function checkBearer(
  header: string | null | undefined,
  secret: string | null | undefined,
): Promise<boolean> {
  if (!secret) return false;
  return timingSafeEqual(header ?? "", `Bearer ${secret}`);
}
