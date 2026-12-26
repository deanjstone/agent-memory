// argus#701: OAuth 2.1 on the memory Worker, so claude.ai's Connectors UI can
// register and sign in. Every test drives the real Worker entrypoint against
// real (simulated) D1, which is also where the OAuth grants and tokens live.
//
// The flow under test is the one claude.ai runs: discover metadata, register
// dynamically (RFC 7591), authorize with PKCE S256 behind the owner's
// MCP_AUTH_TOKEN, exchange the code, call /mcp with the access token, refresh.
// The static `Bearer $MCP_AUTH_TOKEN` path must keep working beside it.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/worker.js";
import { createExecutionContext, workerEnv } from "./appHarness.js";

const TOKEN = "test-owner-token";
const ORIGIN = "https://memory.test";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function call(request: Request, vars: Partial<Env> = {}) {
  return app.fetch(
    request,
    workerEnv({ MCP_AUTH_TOKEN: TOKEN, ...vars }),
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

async function register(overrides: Record<string, unknown> = {}) {
  const res = await call(
    new Request(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...overrides,
      }),
    })
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string; client_secret?: string };
}

function authorizeUrl(clientId: string, params: Record<string, string | undefined>) {
  const url = new URL(`${ORIGIN}/authorize`);
  const all: Record<string, string | undefined> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "state-123",
    code_challenge_method: "S256",
    ...params,
  };
  for (const [k, v] of Object.entries(all)) if (v !== undefined) url.searchParams.set(k, v);
  return url;
}

function submitLogin(url: URL, credential: string, origin: string | null = ORIGIN) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (origin) headers.origin = origin;
  return call(
    new Request(url, { method: "POST", headers, body: new URLSearchParams({ credential }).toString(), redirect: "manual" })
  );
}

async function authorize(clientId: string) {
  const pkce = await pkcePair();
  const res = await submitLogin(authorizeUrl(clientId, { code_challenge: pkce.challenge }), TOKEN);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  return { code: location.searchParams.get("code")!, verifier: pkce.verifier, location };
}

function tokenRequest(body: Record<string, string>, vars: Partial<Env> = {}) {
  return call(
    new Request(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    }),
    vars
  );
}

async function exchange(clientId: string, code: string, verifier: string) {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
}

async function fullFlow() {
  const client = await register();
  const { code, verifier } = await authorize(client.client_id);
  const res = await exchange(client.client_id, code, verifier);
  expect(res.status).toBe(200);
  const tokens = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number; token_type: string };
  return { client, tokens };
}

function toolsList(authorization: string | null, vars: Partial<Env> = {}, origin = ORIGIN) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (authorization !== null) headers.authorization = authorization;
  return call(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    vars
  );
}

async function toolNames(res: Response): Promise<string[]> {
  const body = (await res.json()) as { result?: { tools?: { name: string }[] } };
  return (body.result?.tools ?? []).map((t) => t.name);
}

describe("Worker OAuth 2.1 (argus#701)", () => {
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM oauth_kv"), env.DB.prepare("DELETE FROM oauth_rate_limit")]);
  });

  describe("metadata", () => {
    it("serves authorization server metadata with S256-only PKCE", async () => {
      const res = await call(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
      expect(res.status).toBe(200);
      const meta = (await res.json()) as Record<string, unknown>;
      expect(meta.issuer).toBe(ORIGIN);
      expect(meta.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
      expect(meta.token_endpoint).toBe(`${ORIGIN}/token`);
      expect(meta.registration_endpoint).toBe(`${ORIGIN}/register`);
      expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
      expect(meta.response_types_supported).toEqual(["code"]);
    });

    it("serves protected resource metadata naming /mcp and this issuer", async () => {
      for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
        const res = await call(new Request(`${ORIGIN}${path}`));
        expect(res.status, path).toBe(200);
        const meta = (await res.json()) as Record<string, unknown>;
        expect(meta.resource, path).toBe(`${ORIGIN}/mcp`);
        expect(meta.authorization_servers, path).toEqual([ORIGIN]);
      }
    });

    it("answers a CORS preflight from claude.ai on the token endpoint", async () => {
      const res = await call(
        new Request(`${ORIGIN}/token`, {
          method: "OPTIONS",
          headers: { origin: "https://claude.ai", "access-control-request-method": "POST" },
        })
      );
      expect(res.status).toBeLessThan(300);
      expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
    });
  });

  describe("registration", () => {
    it("registers a public client and returns a client_id", async () => {
      const client = await register();
      expect(client.client_id).toBeTruthy();
    });

    it("rejects a registration with a non-https remote redirect_uri", async () => {
      const res = await call(
        new Request(`${ORIGIN}/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"], token_endpoint_auth_method: "none" }),
        })
      );
      expect(res.status).toBe(400);
    });

    it("does not let a freshly registered client skip the credential check", async () => {
      const client = await register();
      const pkce = await pkcePair();
      const res = await call(new Request(authorizeUrl(client.client_id, { code_challenge: pkce.challenge }), { redirect: "manual" }));
      // GET only renders the login form: no code is issued without the credential.
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.text()).toContain('name="credential"');
    });
  });

  describe("authorize", () => {
    it("issues a code to the registered redirect_uri for the right credential", async () => {
      const client = await register();
      const { code, location } = await authorize(client.client_id);
      expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
      expect(location.searchParams.get("state")).toBe("state-123");
      expect(code).toBeTruthy();
    });

    it("rejects a wrong credential without redirecting", async () => {
      const client = await register();
      const pkce = await pkcePair();
      const res = await submitLogin(authorizeUrl(client.client_id, { code_challenge: pkce.challenge }), "wrong-token");
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
    });

    it("rejects an empty credential without redirecting", async () => {
      const client = await register();
      const pkce = await pkcePair();
      const res = await submitLogin(authorizeUrl(client.client_id, { code_challenge: pkce.challenge }), "");
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
    });

    it("rejects a cross-origin form post even with the right credential", async () => {
      const client = await register();
      const pkce = await pkcePair();
      const res = await submitLogin(authorizeUrl(client.client_id, { code_challenge: pkce.challenge }), TOKEN, "https://evil.example");
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
    });

    it("fails closed when MCP_AUTH_TOKEN is not configured", async () => {
      const client = await register();
      const pkce = await pkcePair();
      const url = authorizeUrl(client.client_id, { code_challenge: pkce.challenge });
      const res = await call(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
          body: "credential=",
          redirect: "manual",
        }),
        { MCP_AUTH_TOKEN: undefined }
      );
      expect(res.status).toBe(503);
      expect(res.headers.get("location")).toBeNull();
    });

    it("rejects an unregistered redirect_uri without redirecting to it", async () => {
      const client = await register();
      const pkce = await pkcePair();
      for (const redirect of ["https://evil.example/cb", `${REDIRECT}/extra`, `${REDIRECT}?x=1`]) {
        const res = await submitLogin(
          authorizeUrl(client.client_id, { code_challenge: pkce.challenge, redirect_uri: redirect }),
          TOKEN
        );
        expect(res.status, redirect).toBe(400);
        expect(res.headers.get("location"), redirect).toBeNull();
      }
    });

    it("rejects an unknown client_id", async () => {
      const pkce = await pkcePair();
      const res = await submitLogin(authorizeUrl("no-such-client", { code_challenge: pkce.challenge }), TOKEN);
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    });

    it("issues no code when the PKCE challenge is missing", async () => {
      const client = await register();
      const res = await submitLogin(authorizeUrl(client.client_id, { code_challenge_method: undefined }), TOKEN);
      expect(issuedCode(res)).toBeNull();
    });

    it("issues no code when a confidential client omits PKCE", async () => {
      const client = await register({ token_endpoint_auth_method: "client_secret_basic" });
      const res = await submitLogin(authorizeUrl(client.client_id, { code_challenge_method: undefined }), TOKEN);
      expect(issuedCode(res)).toBeNull();
    });

    it("issues no code for the plain PKCE method", async () => {
      const client = await register();
      const res = await submitLogin(
        authorizeUrl(client.client_id, { code_challenge: "a".repeat(43), code_challenge_method: "plain" }),
        TOKEN
      );
      expect(issuedCode(res)).toBeNull();
    });

    it("sends anti-framing headers on the login page", async () => {
      const client = await register();
      const pkce = await pkcePair();
      const res = await call(new Request(authorizeUrl(client.client_id, { code_challenge: pkce.challenge })));
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    });
  });

  describe("token", () => {
    it("exchanges a code for an access and refresh token", async () => {
      const { tokens } = await fullFlow();
      expect(tokens.token_type.toLowerCase()).toBe("bearer");
      expect(tokens.access_token).toBeTruthy();
      expect(tokens.refresh_token).toBeTruthy();
      expect(tokens.expires_in).toBeGreaterThan(0);
      expect(tokens.expires_in).toBeLessThanOrEqual(3600);
    });

    it("rejects a replayed code", async () => {
      const client = await register();
      const { code, verifier } = await authorize(client.client_id);
      expect((await exchange(client.client_id, code, verifier)).status).toBe(200);
      const replay = await exchange(client.client_id, code, verifier);
      expect(replay.status).toBe(400);
      expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
    });

    it("revokes the tokens a code issued when that code is replayed", async () => {
      const client = await register();
      const { code, verifier } = await authorize(client.client_id);
      const tokens = (await (await exchange(client.client_id, code, verifier)).json()) as { access_token: string };
      expect((await toolsList(`Bearer ${tokens.access_token}`)).status).toBe(200);

      await exchange(client.client_id, code, verifier);
      expect((await toolsList(`Bearer ${tokens.access_token}`)).status).toBe(401);
    });

    it("rejects the wrong code_verifier", async () => {
      const client = await register();
      const { code } = await authorize(client.client_id);
      const other = await pkcePair();
      const res = await exchange(client.client_id, code, other.verifier);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    });

    it("rejects a code exchanged by a different client", async () => {
      const client = await register();
      const intruder = await register();
      const { code, verifier } = await authorize(client.client_id);
      const res = await exchange(intruder.client_id, code, verifier);
      expect(res.status).toBe(400);
    });

    it("refreshes to a new working access token", async () => {
      const { client, tokens } = await fullFlow();
      const res = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
      expect(res.status).toBe(200);
      const refreshed = (await res.json()) as { access_token: string; refresh_token: string };
      expect(refreshed.access_token).not.toBe(tokens.access_token);
      expect((await toolsList(`Bearer ${refreshed.access_token}`)).status).toBe(200);
    });

    it("stores no token in plaintext", async () => {
      const { tokens } = await fullFlow();
      const { results } = await env.DB.prepare("SELECT key, value FROM oauth_kv").all<{ key: string; value: string }>();
      expect(results.length).toBeGreaterThan(0);
      const secretPart = (token: string) => token.split(":").pop()!;
      for (const row of results) {
        for (const secret of [tokens.access_token, tokens.refresh_token, secretPart(tokens.access_token), secretPart(tokens.refresh_token)]) {
          expect(row.key).not.toContain(secret);
          expect(row.value).not.toContain(secret);
        }
      }
    });
  });

  describe("/mcp", () => {
    it("accepts an OAuth access token", async () => {
      const { tokens } = await fullFlow();
      const res = await toolsList(`Bearer ${tokens.access_token}`);
      expect(res.status).toBe(200);
      expect(await toolNames(res)).toContain("memory_recall");
    });

    it("still accepts the static MCP_AUTH_TOKEN bearer", async () => {
      const res = await toolsList(`Bearer ${TOKEN}`);
      expect(res.status).toBe(200);
      expect(await toolNames(res)).toContain("memory_recall");
    });

    it("rejects no auth with a challenge pointing at resource metadata", async () => {
      const res = await toolsList(null);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource`);
    });

    it("rejects a bad token", async () => {
      for (const bad of ["Bearer not-a-token", "Bearer a:b:c", `Bearer ${TOKEN}x`, `Basic ${btoa(`x:${TOKEN}`)}`]) {
        const res = await toolsList(bad);
        expect(res.status, bad).toBe(401);
      }
    });

    it("does not open the /api data plane to OAuth tokens", async () => {
      const { tokens } = await fullFlow();
      const res = await call(
        new Request(`${ORIGIN}/api/listMemories`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokens.access_token}` },
          body: "{}",
        })
      );
      expect(res.status).toBe(401);
    });
  });

  // argus#792: /mcp used to serve with no auth at all when MCP_AUTH_TOKEN was
  // unset. It now fails closed like /authorize and /api, and the only way to
  // serve it open is the dev-only opt-in, which works on a loopback host only.
  describe("/mcp with MCP_AUTH_TOKEN unset", () => {
    const LOCAL_DEV = "http://localhost:8787";

    it("fails closed with 503 when the token is unset or empty", async () => {
      for (const unset of [undefined, ""]) {
        const res = await toolsList(null, { MCP_AUTH_TOKEN: unset });
        expect(res.status, String(unset)).toBe(503);
      }
    });

    it("does not let an OAuth access token minted earlier through", async () => {
      const { tokens } = await fullFlow();
      const res = await toolsList(`Bearer ${tokens.access_token}`, { MCP_AUTH_TOKEN: undefined });
      expect(res.status).toBe(503);
    });

    it("ignores the dev opt-in on a non-loopback host", async () => {
      const res = await toolsList(null, { MCP_AUTH_TOKEN: undefined, MCP_DEV_ALLOW_UNAUTHENTICATED: "1" });
      expect(res.status).toBe(503);
    });

    it("ignores a dev opt-in value other than 1", async () => {
      for (const value of ["0", "true", ""]) {
        const res = await toolsList(null, { MCP_AUTH_TOKEN: undefined, MCP_DEV_ALLOW_UNAUTHENTICATED: value }, LOCAL_DEV);
        expect(res.status, value).toBe(503);
      }
    });

    it("serves without auth on a loopback host when the dev opt-in is 1", async () => {
      for (const origin of [LOCAL_DEV, "http://127.0.0.1:8787", "http://[::1]:8787"]) {
        const res = await toolsList(null, { MCP_AUTH_TOKEN: undefined, MCP_DEV_ALLOW_UNAUTHENTICATED: "1" }, origin);
        expect(res.status, origin).toBe(200);
        expect(await toolNames(res)).toContain("memory_recall");
      }
    });

    it("does not weaken a configured token", async () => {
      const res = await toolsList(null, { MCP_DEV_ALLOW_UNAUTHENTICATED: "1" }, LOCAL_DEV);
      expect(res.status).toBe(401);
    });
  });

  // argus#790: every grant is bound to a fingerprint of the MCP_AUTH_TOKEN it
  // was signed in with, so rotating the token revokes every grant with no
  // manual step.
  describe("MCP_AUTH_TOKEN rotation", () => {
    const ROTATED = { MCP_AUTH_TOKEN: "rotated-owner-token" };

    function refresh(clientId: string, refreshToken: string, vars: Partial<Env> = {}) {
      return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }, vars);
    }

    it("refuses an access token issued before the rotation at /mcp", async () => {
      const { tokens } = await fullFlow();
      const res = await toolsList(`Bearer ${tokens.access_token}`, ROTATED);
      expect(res.status).toBe(401);
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(challenge).toContain('error="invalid_token"');
      expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    });

    it("refuses a refresh token issued before the rotation at /token", async () => {
      const { client, tokens } = await fullFlow();
      const res = await refresh(client.client_id, tokens.refresh_token, ROTATED);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    });

    it("revokes the grant at /mcp, so rotating back does not revive it", async () => {
      const { client, tokens } = await fullFlow();
      expect((await toolsList(`Bearer ${tokens.access_token}`, ROTATED)).status).toBe(401);
      expect((await toolsList(`Bearer ${tokens.access_token}`)).status).toBe(401);
      expect((await refresh(client.client_id, tokens.refresh_token)).status).toBe(400);
    });

    it("revokes the grant at /token, so rotating back does not revive it", async () => {
      const { client, tokens } = await fullFlow();
      expect((await refresh(client.client_id, tokens.refresh_token, ROTATED)).status).toBe(400);
      expect((await toolsList(`Bearer ${tokens.access_token}`)).status).toBe(401);
      expect((await refresh(client.client_id, tokens.refresh_token)).status).toBe(400);
    });

    it("refuses a code issued before the rotation", async () => {
      const client = await register();
      const { code, verifier } = await authorize(client.client_id);
      const res = await tokenRequest(
        { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier },
        ROTATED
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    });

    it("accepts a new sign-in after the rotation", async () => {
      const client = await register();
      const pkce = await pkcePair();
      const url = authorizeUrl(client.client_id, { code_challenge: pkce.challenge });
      const login = await call(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
          body: new URLSearchParams({ credential: ROTATED.MCP_AUTH_TOKEN }).toString(),
          redirect: "manual",
        }),
        ROTATED
      );
      expect(login.status).toBe(302);
      const res = await tokenRequest(
        { grant_type: "authorization_code", code: issuedCode(login)!, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: pkce.verifier },
        ROTATED
      );
      expect(res.status).toBe(200);
      const tokens = (await res.json()) as { access_token: string; refresh_token: string };
      expect((await toolsList(`Bearer ${tokens.access_token}`, ROTATED)).status).toBe(200);
      expect((await refresh(client.client_id, tokens.refresh_token, ROTATED)).status).toBe(200);
    });

    it("leaves grants working when the token has not changed", async () => {
      const { client, tokens } = await fullFlow();
      expect((await toolsList(`Bearer ${tokens.access_token}`)).status).toBe(200);
      const res = await refresh(client.client_id, tokens.refresh_token);
      expect(res.status).toBe(200);
      const refreshed = (await res.json()) as { access_token: string };
      expect((await toolsList(`Bearer ${refreshed.access_token}`)).status).toBe(200);
    });

    it("leaves the static bearer working under the new token only", async () => {
      expect((await toolsList(`Bearer ${ROTATED.MCP_AUTH_TOKEN}`, ROTATED)).status).toBe(200);
      expect((await toolsList(`Bearer ${TOKEN}`, ROTATED)).status).toBe(401);
    });
  });
});

function issuedCode(res: Response): string | null {
  const location = res.headers.get("location");
  return location ? new URL(location).searchParams.get("code") : null;
}
