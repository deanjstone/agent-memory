// argus#791: per-IP rate limits on the two OAuth routes an anonymous caller
// can drive, and expiry for clients that register but never sign in.
//
//   POST /register    10 per IP per hour, counted whether or not the body is valid
//   POST /authorize   10 per IP per 10 minutes (the credential form, the brute-force target)
//   unused clients    expire 1 hour after registering, unless the owner signs in
//   pending clients   at most 50 at once across all IPs
//
// Everything else — GET /authorize, /token, /mcp by OAuth token or by the static
// bearer — is outside the limits. Like oauth.test.ts, every test drives the
// real Worker entrypoint against real (simulated) D1.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";

const TOKEN = "test-owner-token";
const ORIGIN = "https://memory.test";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const IP_A = "203.0.113.10";
const IP_B = "198.51.100.20";

function call(request: Request, ip: string = IP_A) {
  const headers = new Headers(request.headers);
  headers.set("cf-connecting-ip", ip);
  return app.fetch(
    new Request(request, { headers }),
    workerEnv({ MCP_AUTH_TOKEN: TOKEN }),
    createExecutionContext()
  );
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkcePair() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64Url(digest) };
}

function registerRequest(body: unknown = {
  client_name: "Claude",
  redirect_uris: [REDIRECT],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
}) {
  return new Request(`${ORIGIN}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function register(ip: string = IP_A) {
  const res = await call(registerRequest(), ip);
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(clientId: string, challenge: string) {
  const url = new URL(`${ORIGIN}/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "state-123",
    code_challenge_method: "S256",
    code_challenge: challenge,
  }).toString();
  return url;
}

function submitLogin(url: URL, credential: string, ip: string = IP_A) {
  return call(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: new URLSearchParams({ credential }).toString(),
      redirect: "manual",
    }),
    ip
  );
}

function tokenRequest(body: Record<string, string>, ip: string = IP_A) {
  return call(
    new Request(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    }),
    ip
  );
}

async function signIn(clientId: string, ip: string = IP_A) {
  const pkce = await pkcePair();
  const res = await submitLogin(authorizeUrl(clientId, pkce.challenge), TOKEN, ip);
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await tokenRequest(
    { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: pkce.verifier },
    ip
  );
  expect(exchanged.status).toBe(200);
  return (await exchanged.json()) as { access_token: string; refresh_token: string };
}

function toolsList(authorization: string, ip: string = IP_A) {
  return call(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    ip
  );
}

function expectRateLimited(res: Response, maxSeconds: number) {
  expect(res.status).toBe(429);
  const retryAfter = Number(res.headers.get("retry-after"));
  expect(Number.isInteger(retryAfter)).toBe(true);
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(maxSeconds);
}

// A fixed start, aligned well inside a window, so a test never straddles a
// window boundary by accident.
const START = new Date("2026-10-19T00:00:30Z");

describe("OAuth rate limits (argus#791)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    await env.DB.batch([env.DB.prepare("DELETE FROM oauth_kv"), env.DB.prepare("DELETE FROM oauth_rate_limit")]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("POST /register", () => {
    it("allows 10 registrations per IP per hour, then returns 429 with Retry-After", async () => {
      for (let i = 0; i < 10; i++) await register();
      expectRateLimited(await call(registerRequest()), 3600);
    });

    it("counts invalid registrations too", async () => {
      for (let i = 0; i < 10; i++) expect((await call(registerRequest({}))).status).toBe(400);
      expectRateLimited(await call(registerRequest({})), 3600);
    });

    it("does not limit one IP because another is limited", async () => {
      for (let i = 0; i < 11; i++) await call(registerRequest({}));
      expect((await call(registerRequest({}), IP_A)).status).toBe(429);
      await register(IP_B);
    });

    it("treats addresses in one IPv6 /64 as one caller", async () => {
      for (let i = 0; i < 10; i++) await call(registerRequest({}), `2001:db8:1:2::${i + 1}`);
      expect((await call(registerRequest({}), "2001:db8:1:2:ffff:ffff:ffff:ffff")).status).toBe(429);
      expect((await call(registerRequest({}), "2001:db8:1:3::1")).status).toBe(400);
    });

    it("lets the IP register again once the hour has passed", async () => {
      for (let i = 0; i < 11; i++) await call(registerRequest({}));
      vi.setSystemTime(START.getTime() + 3600 * 1000);
      await register();
    });
  });

  describe("POST /authorize", () => {
    it("allows 10 sign-in attempts per IP per 10 minutes, then refuses even the right credential", async () => {
      const clientId = await register();
      const { challenge } = await pkcePair();
      for (let i = 0; i < 10; i++) expect((await submitLogin(authorizeUrl(clientId, challenge), "wrong")).status).toBe(401);
      const res = await submitLogin(authorizeUrl(clientId, challenge), TOKEN);
      expectRateLimited(res, 600);
      expect(res.headers.get("location")).toBeNull();
    });

    // A registration, a sign-in and 11 sequential login attempts: over the
    // global 30s budget on a loaded runner (memory-mcp#216), so it gets its
    // own, like the cap tests below.
    it("does not limit one IP's sign-in because another is limited", { timeout: 90_000 }, async () => {
      const clientId = await register();
      const { challenge } = await pkcePair();
      for (let i = 0; i < 11; i++) await submitLogin(authorizeUrl(clientId, challenge), "wrong", IP_A);
      await signIn(clientId, IP_B);
    });

    it("lets the IP sign in again once the window has passed", async () => {
      const clientId = await register();
      const { challenge } = await pkcePair();
      for (let i = 0; i < 11; i++) await submitLogin(authorizeUrl(clientId, challenge), "wrong");
      vi.setSystemTime(START.getTime() + 600 * 1000);
      await signIn(clientId);
    });

    it("does not limit GET, which only renders the form", async () => {
      const clientId = await register();
      const { challenge } = await pkcePair();
      for (let i = 0; i < 12; i++) {
        expect((await call(new Request(authorizeUrl(clientId, challenge), { redirect: "manual" }))).status).toBe(200);
      }
    });
  });

  describe("routes outside the limits", () => {
    // A sign-in, 11 registrations and 11 sign-in attempts: over the global
    // 30s budget on a loaded runner (memory-mcp#216), so it gets its own.
    it("keeps /token and /mcp working for an IP that has hit both limits", { timeout: 90_000 }, async () => {
      const clientId = await register();
      const tokens = await signIn(clientId);
      const { challenge } = await pkcePair();
      for (let i = 0; i < 11; i++) await call(registerRequest({}));
      for (let i = 0; i < 11; i++) await submitLogin(authorizeUrl(clientId, challenge), "wrong");

      expect((await toolsList(`Bearer ${TOKEN}`)).status).toBe(200);
      expect((await toolsList(`Bearer ${tokens.access_token}`)).status).toBe(200);
      const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
      expect(refreshed.status).toBe(200);
    });
  });

  describe("unused clients", () => {
    it("expire an hour after registering if the owner never signs in", async () => {
      const clientId = await register();
      const { challenge } = await pkcePair();
      vi.setSystemTime(START.getTime() + 3601 * 1000);
      const res = await call(new Request(authorizeUrl(clientId, challenge), { redirect: "manual" }));
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Invalid client_id");
    });

    it("keep the full registration lifetime once the owner signs in", async () => {
      const clientId = await register();
      const tokens = await signIn(clientId);
      vi.setSystemTime(START.getTime() + 2 * 3600 * 1000);
      const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
      expect(refreshed.status).toBe(200);
    });

    // 50 sequential registrations under the global 30s budget timed out at
    // 33.9s and 46.3s on a contended runner (argus#867); same cure as below.
    it("are capped at 50 across all IPs, with 429 until the oldest expires", { timeout: 90_000 }, async () => {
      for (let i = 0; i < 50; i++) await register(`192.0.2.${i + 1}`);
      expectRateLimited(await call(registerRequest(), IP_B), 3600);

      vi.setSystemTime(START.getTime() + 3601 * 1000);
      await register(IP_B);
    });

    // 51 sequential registrations: ~1s on an idle box, 11-33s on a contended
    // runner (argus#822). The registrations stay sequential because the cap
    // check reads the pending count before the insert, so running them
    // together would test a race instead of the cap. The budget is this
    // test's own so the global 30s one stays tight for everything else.
    it("do not count signed-in clients against the cap", { timeout: 90_000 }, async () => {
      const signedIn = await register(IP_B);
      await signIn(signedIn, IP_B);
      for (let i = 0; i < 49; i++) await register(`192.0.2.${i + 1}`);
      await register("192.0.2.200");
    });
  });
});
