import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { toStorageState, CookieImportError } from "../src/auth-import";
import {
  DEFAULT_T3_COOKIES_PATH,
  decryptCookieValue,
  readChromiumCookies,
} from "../src/chromium-cookies";
import { writeStorageState } from "../src/auth-store";

// Everything below is synthetic: the DB is built and encrypted here with the
// documented `--password-store=basic` recipe, never read from a real profile.
const KEY = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
const IV = Buffer.alloc(16, 0x20);

function encrypt(plain: Buffer, prefix = "v10"): Buffer {
  const cipher = createCipheriv("aes-128-cbc", KEY, IV);
  return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()]);
}

/** Chromium meta 24+ prepends SHA-256(host_key) to the plaintext before encrypting. */
function encryptWithHostHash(host: string, value: string): Buffer {
  const hash = createHash("sha256").update(host).digest();
  return encrypt(Buffer.concat([hash, Buffer.from(value)]));
}

interface Row {
  host_key: string;
  name: string;
  value?: string;
  encrypted_value?: Buffer;
  path?: string;
  expires_utc?: number;
  is_secure?: number;
  is_httponly?: number;
  samesite?: number;
}

function buildDb(file: string, version: number, rows: Row[]): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
    CREATE TABLE cookies (
      creation_utc INTEGER NOT NULL, host_key TEXT NOT NULL, top_frame_site_key TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL, value TEXT NOT NULL, encrypted_value BLOB NOT NULL, path TEXT NOT NULL,
      expires_utc INTEGER NOT NULL, is_secure INTEGER NOT NULL, is_httponly INTEGER NOT NULL,
      samesite INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT INTO meta (key, value) VALUES ('version', ?)").run(String(version));
  const insert = db.prepare(
    `INSERT INTO cookies (creation_utc, host_key, name, value, encrypted_value, path, expires_utc,
       is_secure, is_httponly, samesite) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const r of rows) {
    insert.run(
      r.host_key,
      r.name,
      r.value ?? "",
      r.encrypted_value ?? Buffer.alloc(0),
      r.path ?? "/",
      r.expires_utc ?? 0,
      r.is_secure ?? 1,
      r.is_httponly ?? 0,
      r.samesite ?? -1
    );
  }
  db.close();
}

const AUTH = "a".repeat(40);
const CT0 = "b".repeat(32);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "x-mcp-chromium-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("decryptCookieValue", () => {
  it("decrypts a v10 value", () => {
    expect(decryptCookieValue(encrypt(Buffer.from(AUTH)), false)).toBe(AUTH);
  });

  it("strips the 32-byte host hash when asked", () => {
    expect(decryptCookieValue(encryptWithHostHash(".x.com", AUTH), true)).toBe(AUTH);
  });

  it("leaves the hash in place when the DB predates it", () => {
    const hashed = encryptWithHostHash(".x.com", AUTH);
    expect(decryptCookieValue(hashed, false)).not.toBe(AUTH);
  });

  it("rejects a prefix other than v10 without echoing the bytes", () => {
    const err = catchError(() => decryptCookieValue(encrypt(Buffer.from(AUTH), "v11"), false));
    expect(err).toBeInstanceOf(CookieImportError);
    expect((err as Error).message).toMatch(/v11/);
    expect((err as Error).message).not.toContain(AUTH);
  });

  it("rejects ciphertext that does not decrypt", () => {
    const bad = Buffer.concat([Buffer.from("v10"), Buffer.alloc(16, 7)]);
    expect(() => decryptCookieValue(bad, false)).toThrow(CookieImportError);
  });
});

describe("readChromiumCookies", () => {
  it("reads and decrypts x.com rows from a meta-24 database", () => {
    const file = path.join(dir, "Cookies");
    buildDb(file, 24, [
      { host_key: ".x.com", name: "auth_token", encrypted_value: encryptWithHostHash(".x.com", AUTH), is_httponly: 1, samesite: 0 },
      { host_key: ".x.com", name: "ct0", encrypted_value: encryptWithHostHash(".x.com", CT0), samesite: 1 },
    ]);

    const state = toStorageState(readChromiumCookies(file));

    expect(state.cookies.map((c) => [c.name, c.value]).sort()).toEqual([
      ["auth_token", AUTH],
      ["ct0", CT0],
    ]);
    expect(state.cookies.find((c) => c.name === "auth_token")).toMatchObject({
      domain: ".x.com",
      httpOnly: true,
      secure: true,
      sameSite: "None",
    });
    expect(state.cookies.find((c) => c.name === "ct0")?.sameSite).toBe("Lax");
  });

  it("reads a pre-24 database without stripping anything", () => {
    const file = path.join(dir, "Cookies");
    buildDb(file, 23, [
      { host_key: ".x.com", name: "auth_token", encrypted_value: encrypt(Buffer.from(AUTH)) },
      { host_key: ".x.com", name: "ct0", encrypted_value: encrypt(Buffer.from(CT0)) },
    ]);

    const state = toStorageState(readChromiumCookies(file));

    expect(state.cookies.find((c) => c.name === "auth_token")?.value).toBe(AUTH);
  });

  it("uses the plaintext value column when encrypted_value is empty", () => {
    const file = path.join(dir, "Cookies");
    buildDb(file, 24, [
      { host_key: ".x.com", name: "auth_token", value: AUTH },
      { host_key: ".x.com", name: "ct0", value: CT0 },
    ]);

    expect(toStorageState(readChromiumCookies(file)).cookies).toHaveLength(2);
  });

  it("converts WebKit-epoch expiry to unix seconds and keeps session cookies at -1", () => {
    const file = path.join(dir, "Cookies");
    const unix = 1_800_000_000;
    buildDb(file, 24, [
      { host_key: ".x.com", name: "auth_token", value: AUTH, expires_utc: (unix + 11_644_473_600) * 1_000_000 },
      { host_key: ".x.com", name: "ct0", value: CT0, expires_utc: 0 },
    ]);

    const state = toStorageState(readChromiumCookies(file));

    expect(state.cookies.find((c) => c.name === "auth_token")?.expires).toBe(unix);
    expect(state.cookies.find((c) => c.name === "ct0")?.expires).toBe(-1);
  });

  it("keeps twitter.com rows and never touches other sites' cookies", () => {
    const file = path.join(dir, "Cookies");
    buildDb(file, 24, [
      { host_key: ".x.com", name: "auth_token", value: AUTH },
      { host_key: ".twitter.com", name: "ct0", value: CT0 },
      // Undecryptable on purpose: if the reader decrypted unrelated rows this would throw.
      { host_key: ".google.com", name: "SID", encrypted_value: Buffer.from("v10garbage") },
      { host_key: ".notx.com", name: "other", value: "z" },
    ]);

    const names = readChromiumCookies(file).map((c) => c.name).sort();

    expect(names).toEqual(["auth_token", "ct0"]);
  });

  it("fails clearly when the session cookies are not in the profile", () => {
    const file = path.join(dir, "Cookies");
    buildDb(file, 24, [{ host_key: ".x.com", name: "guest_id", value: "v1:1" }]);

    expect(() => toStorageState(readChromiumCookies(file))).toThrow(/auth_token and ct0/);
  });

  it("names the path when the database is missing", () => {
    const file = path.join(dir, "nope", "Cookies");
    expect(() => readChromiumCookies(file)).toThrow(file);
  });

  it("does not modify or lock the source database", () => {
    const file = path.join(dir, "Cookies");
    buildDb(file, 24, [{ host_key: ".x.com", name: "auth_token", value: AUTH }]);
    const before = readFileSync(file);

    readChromiumCookies(file);

    expect(readFileSync(file).equals(before)).toBe(true);
  });
});

describe("DEFAULT_T3_COOKIES_PATH", () => {
  it("points at the T3 preview profile's Cookies file under the home directory", () => {
    expect(DEFAULT_T3_COOKIES_PATH).toMatch(
      /\.t3\/userdata\/server-browser\/profiles\/default\/Default\/Cookies$/
    );
    expect(path.isAbsolute(DEFAULT_T3_COOKIES_PATH)).toBe(true);
  });
});

describe("writeStorageState", () => {
  it("creates the directory and writes the file at 0600", () => {
    const file = path.join(dir, "auth", "twitter.json");
    writeStorageState(file, { cookies: [], origins: [] });

    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("tightens an existing file that was wider than 0600", () => {
    const file = path.join(dir, "auth", "twitter.json");
    mkdirSync(path.dirname(file));
    writeFileSync(file, "{}");
    chmodSync(file, 0o644);

    writeStorageState(file, { cookies: [], origins: [] });

    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}
