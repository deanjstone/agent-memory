/**
 * Building a Playwright auth state from a real browser session.
 *
 * Why this exists instead of an automated login: X replaced its login flow with
 * a new onboarding API (`/i/jfapi/onboarding/web/actions/*`). Driving the new
 * form from Playwright submits `begin_login` successfully — the endpoint returns
 * 200 — but X then declines to issue the next onboarding step to an automated
 * client, so the flow never reaches the password field. Retrying it just piles
 * automated sign-in attempts onto a young account, which is the exact risk
 * argus#230 set out to avoid.
 *
 * So the session is imported rather than earned: sign in once as a human, export
 * the cookies, and hand them to this. That is also what #230 originally
 * specified — "a cookie/session-auth MCP server".
 *
 * Everything here is pure. The CLI does the file I/O.
 */

export interface PlaywrightCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

export interface StorageState {
  cookies: PlaywrightCookie[];
  origins: unknown[];
}

/**
 * The two cookies an X session actually turns on. `auth_token` is the session
 * itself; `ct0` is the CSRF token the web client sends alongside it. An import
 * missing either will load but browse signed-out, which surfaces much later as
 * a confusing BookmarksAuthError.
 */
export const REQUIRED_COOKIES = ["auth_token", "ct0"] as const;

export class CookieImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CookieImportError";
  }
}

/** Cookie-Editor and EditThisCookie spell sameSite differently from Playwright. */
function normaliseSameSite(value: unknown): PlaywrightCookie["sameSite"] {
  const raw = String(value ?? "").toLowerCase();
  if (raw === "strict") return "Strict";
  if (raw === "none" || raw === "no_restriction") return "None";
  // "lax", "unspecified", undefined, and anything unrecognised.
  return "Lax";
}

/**
 * Browser extensions export `expirationDate` as float seconds and omit it
 * entirely for session cookies, where Playwright wants `expires: -1`.
 */
function normaliseExpiry(cookie: Record<string, unknown>): number {
  const raw = cookie.expires ?? cookie.expirationDate;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return -1;
  return Math.floor(raw);
}

function normaliseDomain(domain: unknown): string {
  const raw = String(domain ?? "").trim();
  if (!raw) return ".x.com";
  return raw.startsWith(".") || raw.startsWith("http") ? raw : `.${raw}`;
}

function normaliseCookie(input: Record<string, unknown>): PlaywrightCookie | null {
  const name = typeof input.name === "string" ? input.name : "";
  const value = typeof input.value === "string" ? input.value : "";
  if (!name || !value) return null;

  return {
    name,
    value,
    domain: normaliseDomain(input.domain),
    path: typeof input.path === "string" && input.path ? input.path : "/",
    expires: normaliseExpiry(input),
    httpOnly: Boolean(input.httpOnly),
    secure: input.secure === undefined ? true : Boolean(input.secure),
    sameSite: normaliseSameSite(input.sameSite),
  };
}

/**
 * Accepts either a Playwright storage state (pass it straight back through) or a
 * browser extension's cookie-array export, and returns a storage state.
 *
 * Cookies for domains other than X are dropped rather than carried: an export
 * taken from a logged-in browser routinely contains the whole cookie jar, and
 * there is no reason to hand Google or Cloudflare cookies to a scraper.
 */
export function toStorageState(parsed: unknown): StorageState {
  const rawCookies = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as StorageState).cookies)
      ? (parsed as StorageState).cookies
      : null;

  if (!rawCookies) {
    throw new CookieImportError(
      "Unrecognised cookie file: expected a Playwright storage state " +
        '({"cookies": [...]}) or a browser extension\'s cookie array.'
    );
  }

  const cookies = rawCookies
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map(normaliseCookie)
    .filter((c): c is PlaywrightCookie => c !== null)
    .filter((c) => /(^|\.)(x|twitter)\.com$/.test(c.domain.replace(/^\./, "")));

  assertUsable(cookies);

  return { cookies, origins: [] };
}

/** Build a storage state from the two cookies that matter, typed in by hand. */
export function fromTokens(authToken: string, ct0: string): StorageState {
  const base = { domain: ".x.com", path: "/", expires: -1, secure: true } as const;

  const cookies: PlaywrightCookie[] = [
    { ...base, name: "auth_token", value: authToken.trim(), httpOnly: true, sameSite: "None" },
    { ...base, name: "ct0", value: ct0.trim(), httpOnly: false, sameSite: "Lax" },
  ];

  assertUsable(cookies);

  return { cookies, origins: [] };
}

function assertUsable(cookies: PlaywrightCookie[]): void {
  // A present-but-empty cookie is the same as an absent one, and is what you get
  // from copying a blank field out of devtools.
  const present = new Set(cookies.filter((c) => c.value.trim() !== "").map((c) => c.name));
  const missing = REQUIRED_COOKIES.filter((name) => !present.has(name));

  if (missing.length > 0) {
    throw new CookieImportError(
      `Import is missing ${missing.join(" and ")}. An X session needs both ` +
        `auth_token and ct0; without them the browser loads but stays signed out. ` +
        `Export cookies for x.com while signed in, not for twitter.com.`
    );
  }
}
