/**
 * Reading a session out of a Chromium `Cookies` SQLite file.
 *
 * T3's built-in preview browser runs Chromium with `--password-store=basic`, so
 * `encrypted_value` is `v10` + AES-128-CBC under a key every such profile shares
 * (a fixed password, not a per-user secret). That is what makes the profile
 * readable without a keyring. A profile on the OS keyring uses `v11` and is
 * refused here rather than guessed at.
 *
 * Values are decrypted only for x.com/twitter.com rows, and no value is ever
 * put in an error message.
 */
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CookieImportError } from "./auth-import";

export const DEFAULT_T3_COOKIES_PATH = path.join(
  homedir(),
  ".t3/userdata/server-browser/profiles/default/Default/Cookies"
);

const KEY = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
const IV = Buffer.alloc(16, 0x20);

/** From meta version 24 Chromium prepends SHA-256(host_key) to the plaintext. */
const HOST_HASH_BYTES = 32;
const HOST_HASH_META_VERSION = 24;

/** Microseconds between 1601-01-01 (WebKit epoch) and 1970-01-01. */
const WEBKIT_EPOCH_OFFSET_SECONDS = 11_644_473_600;

const SAME_SITE: Record<number, string> = {
  0: "no_restriction",
  1: "lax",
  2: "strict",
};

export function decryptCookieValue(encrypted: Uint8Array, hasHostHash: boolean): string {
  const buffer = Buffer.from(encrypted);
  const prefix = buffer.subarray(0, 3).toString("latin1");
  if (prefix !== "v10") {
    throw new CookieImportError(
      `Unsupported cookie encryption prefix "${prefix.replace(/[^\x20-\x7e]/g, "?")}": only v10 ` +
        "(a profile run with --password-store=basic) can be read."
    );
  }

  let plain: Buffer;
  try {
    const decipher = createDecipheriv("aes-128-cbc", KEY, IV);
    plain = Buffer.concat([decipher.update(buffer.subarray(3)), decipher.final()]);
  } catch {
    throw new CookieImportError(
      "A v10 cookie did not decrypt with the basic-store key; the profile may use the OS keyring."
    );
  }

  return (hasHostHash ? plain.subarray(HOST_HASH_BYTES) : plain).toString("utf-8");
}

interface CookieRow {
  host_key: string;
  name: string;
  value: string;
  encrypted_value: Uint8Array;
  path: string;
  expires_utc: bigint;
  is_secure: bigint;
  is_httponly: bigint;
  samesite: bigint;
}

/** Checks the shape of a row at the SQLite boundary rather than asserting it. */
function parseCookieRow(raw: Record<string, unknown>): CookieRow {
  const { host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite } = raw;
  if (
    typeof host_key !== "string" ||
    typeof name !== "string" ||
    typeof value !== "string" ||
    !(encrypted_value instanceof Uint8Array) ||
    typeof path !== "string" ||
    typeof expires_utc !== "bigint" ||
    typeof is_secure !== "bigint" ||
    typeof is_httponly !== "bigint" ||
    typeof samesite !== "bigint"
  ) {
    throw new CookieImportError("The cookie database has a row whose columns are not the expected types.");
  }
  return { host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite };
}

/**
 * Returns the x.com / twitter.com cookies in Cookie-Editor export shape, ready
 * for `toStorageState`, which does the normalising and the auth_token/ct0 check.
 *
 * The database is copied to a private temp directory first: Chromium may hold
 * the live file open, and this never writes to the source.
 */
export function readChromiumCookies(dbPath: string): Record<string, unknown>[] {
  if (!existsSync(dbPath)) {
    throw new CookieImportError(`No Chromium cookie database at ${dbPath}.`);
  }

  const scratch = mkdtempSync(path.join(tmpdir(), "x-mcp-cookies-"));
  try {
    const copy = path.join(scratch, "Cookies");
    copyFileSync(dbPath, copy);
    for (const suffix of ["-wal", "-journal"]) {
      if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, copy + suffix);
    }

    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      return readRows(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function readRows(db: DatabaseSync): Record<string, unknown>[] {
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
    | { value: string }
    | undefined;
  const hasHostHash = Number.parseInt(meta?.value ?? "0", 10) >= HOST_HASH_META_VERSION;

  // WebKit-epoch microseconds are ~1.3e16, past Number.MAX_SAFE_INTEGER, so integers come back as bigint.
  const statement = db.prepare(
      `SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite
         FROM cookies
        WHERE host_key IN ('x.com', '.x.com', 'twitter.com', '.twitter.com')
           OR host_key LIKE '%.x.com' OR host_key LIKE '%.twitter.com'`
  );
  statement.setReadBigInts(true);
  const rows = statement.all().map(parseCookieRow);

  return rows.map((row) => ({
    name: row.name,
    value:
      row.encrypted_value.length > 0
        ? decryptCookieValue(row.encrypted_value, hasHostHash)
        : row.value,
    domain: row.host_key,
    path: row.path,
    expirationDate: toUnixSeconds(row.expires_utc),
    httpOnly: row.is_httponly === 1n,
    secure: row.is_secure === 1n,
    sameSite: SAME_SITE[Number(row.samesite)] ?? "unspecified",
  }));
}

/** 0 means a session cookie; `toStorageState` turns an absent expiry into -1. */
function toUnixSeconds(expiresUtc: bigint): number | undefined {
  const micros = Number(expiresUtc);
  if (!Number.isFinite(micros) || micros <= 0) return undefined;
  return Math.floor(micros / 1_000_000) - WEBKIT_EPOCH_OFFSET_SECONDS;
}
