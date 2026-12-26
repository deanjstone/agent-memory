// OAuth 2.1 for a single-owner MCP Worker (argus#701), shaped so a second
// Worker can import it rather than grow its own implementation (argus#123).
// Nothing here knows about memories: a Worker supplies its MCP handler, its
// fallback handler, its D1 database and its owner credential.
//
// What it serves, via @cloudflare/workers-oauth-provider:
//   /.well-known/oauth-authorization-server   RFC 8414 metadata
//   /.well-known/oauth-protected-resource[/…]  RFC 9728 metadata
//   /register                                  RFC 7591 dynamic registration
//   /authorize                                 owner sign-in (./authorize.ts)
//   /token                                     code exchange, refresh, revoke
//   <mcpRoute>                                 MCP, behind an OAuth access token
//
// Every grant is bound to a fingerprint of the owner credential it was signed
// in with (./grantBinding.ts, argus#790). Rotating the credential makes every
// earlier grant fail at /token and at <mcpRoute>, and revokes it there.
//
// The library was chosen over writing OAuth here because apps/email already
// runs it in production for its own /mcp, and it already does the parts that
// are easy to get wrong: exact redirect_uri matching, S256-only PKCE, hashed
// token storage with encrypted grant props, single-use 10-minute codes, and
// refresh-token rotation.
//
// Beside OAuth, the Worker's static owner bearer (`Authorization: Bearer
// <credential>`) keeps reaching the MCP handler directly, for CLI clients that
// were configured with it before OAuth existed.
import { OAuthError, OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { handleAuthorize } from "./authorize.js";
import { createD1KvNamespace } from "./d1Kv.js";
import { grantMatchesCredential } from "./grantBinding.js";
import {
  AUTHORIZE_LIMIT,
  REGISTER_LIMIT,
  callerKey,
  checkPendingClientCap,
  hitRateLimit,
  markClientAuthorized,
  markClientPending,
  tooManyRequests,
} from "./limits.js";
import { checkBearer } from "../utils/bearerAuth.js";

export { createD1KvNamespace } from "./d1Kv.js";

type Handler<E> = (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>;

export interface OAuthWorkerOptions<E> {
  /** Human-readable name, used on the sign-in page and in resource metadata. */
  resourceName: string;
  /** The MCP endpoint path, e.g. "/mcp". Exact match only. */
  mcpRoute: string;
  /** Serves an authenticated MCP request (OAuth token or static bearer). */
  mcpHandler: Handler<E>;
  /** Serves every request that is not MCP or an OAuth endpoint. */
  defaultHandler: Handler<E>;
  /** The owner credential checked at /authorize and accepted as a static bearer. */
  ownerCredential: (env: E) => string | undefined;
  /**
   * The D1 database holding the `oauth_kv` table (migrations/0005_oauth_kv.sql)
   * and the `oauth_rate_limit` table (migrations/0006_oauth_rate_limit.sql).
   */
  database: (env: E) => D1Database;
}

const AUTHORIZE_ENDPOINT = "/authorize";
const TOKEN_ENDPOINT = "/token";
const REGISTRATION_ENDPOINT = "/register";
const PROTECTED_RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const OWNER_USER_ID = "owner";

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CLIENT_REGISTRATION_TTL_SECONDS = 90 * 24 * 60 * 60;

type ProviderEnv<E> = E & { OAUTH_KV: KVNamespace; OAUTH_PROVIDER: OAuthHelpers };

export function createOAuthWorker<E>(options: OAuthWorkerOptions<E>) {
  // Each origin is its own issuer and resource (workers.dev, the custom domain
  // and local dev all differ), so tokens stay bound to the host that issued them.
  const providers = new Map<string, OAuthProvider<ProviderEnv<E>>>();

  function providerFor(origin: string): OAuthProvider<ProviderEnv<E>> {
    const existing = providers.get(origin);
    if (existing) return existing;
    const provider = new OAuthProvider<ProviderEnv<E>>({
      apiRoute: options.mcpRoute,
      apiHandler: {
        fetch: async (request, env, ctx) => {
          // ctx.props is the grant's decrypted props, set by the library once
          // the access token has validated.
          const props = (ctx as ExecutionContext & { props?: unknown }).props;
          if (!(await grantMatchesCredential(props, options.ownerCredential(env)))) {
            return revokedAccessToken(request as Request, env, origin, options.mcpRoute);
          }
          return options.mcpHandler(request as Request, env, ctx);
        },
      },
      defaultHandler: {
        fetch: (request, env, ctx) => {
          if (new URL(request.url).pathname === AUTHORIZE_ENDPOINT) {
            return handleAuthorize(request as Request, env.OAUTH_PROVIDER, {
              resourceName: options.resourceName,
              credential: options.ownerCredential(env),
              userId: OWNER_USER_ID,
              onAuthorized: (clientId) => markClientAuthorized(options.database(env), clientId),
            });
          }
          return options.defaultHandler(request as Request, env, ctx);
        },
      },
      authorizeEndpoint: AUTHORIZE_ENDPOINT,
      tokenEndpoint: TOKEN_ENDPOINT,
      clientRegistrationEndpoint: REGISTRATION_ENDPOINT,
      accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
      clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
      // CIMD makes the server fetch a client-supplied URL; claude.ai uses
      // dynamic registration, so there is no reason to accept that.
      clientIdMetadataDocumentEnabled: false,
      // argus#790: a code or refresh token from a grant signed in under an
      // earlier credential is refused. invalid_grant makes the library revoke
      // the grant and every token it issued.
      async tokenExchangeCallback({ props, env }) {
        if (!(await grantMatchesCredential(props, options.ownerCredential(env)))) {
          throw new OAuthError("invalid_grant", {
            description: "The grant was issued under an owner credential that has since been rotated",
            internal: { category: "token-exchange-callback", reason: "owner_credential_rotated" },
          });
        }
      },
      resourceMetadata: {
        // The library accepts http only on a loopback host, which is what
        // `wrangler dev` serves on; every deployed origin is https.
        resource: `${origin}${options.mcpRoute}`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        resource_name: options.resourceName,
      },
      onError({ status, code, internal }) {
        // Codes and categories only: never the request, a token or a credential.
        console.warn("OAuth error", { status, code, category: internal?.category, reason: internal?.reason });
      },
    });
    providers.set(origin, provider);
    return provider;
  }

  // An access token from a grant signed in under an earlier credential: revoke
  // the grant, then answer like any other invalid token so the client signs in
  // again.
  async function revokedAccessToken(request: Request, env: ProviderEnv<E>, origin: string, mcpRoute: string): Promise<Response> {
    const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const summary = await env.OAUTH_PROVIDER.unwrapToken(token);
    if (summary) await env.OAUTH_PROVIDER.revokeGrant(summary.grantId, summary.userId);
    console.warn("OAuth error", { status: 401, code: "invalid_token", category: "protected-resource", reason: "owner_credential_rotated" });
    return Response.json(
      { error: "invalid_token", error_description: "The grant was issued under an owner credential that has since been rotated" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer realm="OAuth", resource_metadata="${origin}${PROTECTED_RESOURCE_METADATA}${mcpRoute}", error="invalid_token"`,
        },
      }
    );
  }

  // argus#791: a per-IP limit and a cap on clients nobody has signed in with,
  // then the library's registration, then a short expiry on the new client
  // until the owner approves it at /authorize.
  async function register(request: Request, env: ProviderEnv<E>, ctx: ExecutionContext): Promise<Response> {
    const db = options.database(env);
    const limited = (await hitRateLimit(db, REGISTER_LIMIT, callerKey(request))) ?? (await checkPendingClientCap(db));
    if (limited) return tooManyRequests(limited);
    const response = await providerFor(new URL(request.url).origin).fetch(request, env, ctx);
    if (response.status === 201) {
      const { client_id: clientId } = (await response.clone().json()) as { client_id: string };
      await markClientPending(db, clientId);
    }
    return response;
  }

  return {
    async fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === options.mcpRoute) {
        const credential = options.ownerCredential(env);
        if (await checkBearer(request.headers.get("authorization"), credential)) {
          return options.mcpHandler(request, env, ctx);
        }
      } else if (url.pathname.startsWith(options.mcpRoute)) {
        // The library matches apiRoute as a prefix; only the exact route is MCP.
        return options.defaultHandler(request, env, ctx);
      }
      const providerEnv = { ...env, OAUTH_KV: createD1KvNamespace(options.database(env)) } as ProviderEnv<E>;
      if (url.pathname === PROTECTED_RESOURCE_METADATA) {
        // RFC 9728 puts a path-bearing resource's metadata at the suffixed URL,
        // which is all the library serves. Clients that skip the 401 challenge
        // and probe the bare well-known path (some MCP clients do) get the
        // same document instead of a 404.
        url.pathname = `${PROTECTED_RESOURCE_METADATA}${options.mcpRoute}`;
        return providerFor(url.origin).fetch(new Request(url, request), providerEnv, ctx);
      }
      if (request.method === "POST" && url.pathname === REGISTRATION_ENDPOINT) {
        return register(request, providerEnv, ctx);
      }
      if (request.method === "POST" && url.pathname === AUTHORIZE_ENDPOINT) {
        // argus#791: the credential form, limited before anything is parsed.
        const limited = await hitRateLimit(options.database(env), AUTHORIZE_LIMIT, callerKey(request));
        if (limited) return tooManyRequests(limited);
      }
      return providerFor(url.origin).fetch(request, providerEnv, ctx);
    },
  };
}
