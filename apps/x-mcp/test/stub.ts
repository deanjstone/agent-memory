/**
 * A hand-built test double for a large interface (a Playwright `Page`, say). The caller names the
 * type it is used as; the double carries only the members the code under test touches.
 */
export function stub<T>(double: unknown): T {
  return double as T;
}
