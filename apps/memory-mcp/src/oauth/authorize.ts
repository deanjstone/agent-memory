// The /authorize step: the one place an OAuth grant is created, and so the one
// place the owner's credential is checked. Nothing a client sends — a dynamic
// registration, a crafted query string, a GET — reaches completeAuthorization()
// without a POST carrying the owner credential.
import { AuthorizationError, type AuthRequest, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { credentialFingerprint } from "./grantBinding.js";
import { timingSafeEqual } from "../utils/bearerAuth.js";

export interface AuthorizeOptions {
  /** Shown on the login page ("Sign in to <resourceName>"). */
  resourceName: string;
  /** The owner credential; unset makes /authorize fail closed with 503. */
  credential: string | undefined;
  /** Single-owner deployments use one fixed user id for every grant. */
  userId: string;
  /** Runs once the owner has approved a client, before the redirect. */
  onAuthorized?: (clientId: string) => Promise<void>;
}

const MAX_FORM_BYTES = 4096;

export async function handleAuthorize(
  request: Request,
  helpers: OAuthHelpers,
  options: AuthorizeOptions
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  if (!options.credential) {
    return htmlPage("Sign-in unavailable", "<p>This server has no owner credential configured.</p>", 503);
  }

  let oauthRequest: AuthRequest;
  try {
    oauthRequest = await helpers.parseAuthRequest(request);
  } catch (error) {
    if (error instanceof AuthorizationError) return authorizationError(error);
    throw error;
  }

  // OAuth 2.1 and the MCP auth spec require PKCE with S256 for every client.
  // The library already refuses `plain` and requires PKCE of public clients;
  // this closes the remaining gap, a confidential client that omits it.
  if (!oauthRequest.codeChallenge || oauthRequest.codeChallengeMethod !== "S256") {
    return errorRedirect(oauthRequest, "invalid_request", "PKCE with code_challenge_method=S256 is required");
  }

  const client = await helpers.lookupClient(oauthRequest.clientId);
  if (!client) {
    return htmlPage("Unknown client", "<p>This OAuth client is not registered.</p>", 400);
  }
  const clientName = client.clientName?.trim() || "An MCP client";

  if (request.method === "GET") {
    return loginPage(options.resourceName, clientName, oauthRequest.redirectUri, 200);
  }

  // Browsers always send Origin on a form POST. A mismatch means another site
  // is submitting the form; absence means a non-browser caller, which still
  // has to present the credential below.
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== new URL(request.url).origin) {
    return htmlPage("Sign-in rejected", "<p>The request origin is invalid.</p>", 403);
  }

  const submitted = await readCredential(request);
  if (submitted === null) {
    return htmlPage("Sign-in rejected", "<p>The submitted form is invalid.</p>", 400);
  }
  if (!(await timingSafeEqual(submitted, options.credential))) {
    return loginPage(options.resourceName, clientName, oauthRequest.redirectUri, 401, "That credential is not valid.");
  }

  const { redirectTo } = await helpers.completeAuthorization({
    request: oauthRequest,
    userId: options.userId,
    metadata: { clientName },
    scope: oauthRequest.scope,
    // argus#790: the grant is valid only while this credential is current.
    props: {
      sub: options.userId,
      clientId: oauthRequest.clientId,
      credentialFingerprint: await credentialFingerprint(options.credential),
    },
  });
  await options.onAuthorized?.(oauthRequest.clientId);
  return redirect(redirectTo);
}

async function readCredential(request: Request): Promise<string | null> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded")) return null;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_FORM_BYTES) return null;
  const body = new TextDecoder().decode(bytes);
  const credential = new URLSearchParams(body).get("credential");
  return credential ?? null;
}

function authorizationError(error: AuthorizationError): Response {
  // redirectTo is set only once the library has validated redirect_uri against
  // the client's registered set; without it the error renders here, so an
  // unregistered redirect_uri is never followed.
  if (error.redirectTo) return redirect(error.redirectTo);
  return htmlPage("Invalid authorization request", `<p>${escapeHtml(error.description)}</p>`, 400);
}

function errorRedirect(request: AuthRequest, code: string, description: string): Response {
  const url = new URL(request.redirectUri);
  url.searchParams.set("error", code);
  url.searchParams.set("error_description", description);
  if (request.state) url.searchParams.set("state", request.state);
  if (request.issuer) url.searchParams.set("iss", request.issuer);
  return redirect(url.toString());
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

function loginPage(resourceName: string, clientName: string, redirectUri: string, status: number, error?: string): Response {
  return htmlPage(
    `Sign in to ${resourceName}`,
    `<h1>Sign in to ${escapeHtml(resourceName)}</h1>
    <p><strong>${escapeHtml(clientName)}</strong> is asking for access to ${escapeHtml(resourceName)}.</p>
    <p>It will return to <code>${escapeHtml(urlLabel(redirectUri))}</code>.</p>
    ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
    <form method="post">
      <label for="credential">Owner token</label>
      <input id="credential" name="credential" type="password" autocomplete="current-password" required autofocus>
      <button type="submit">Authorize</button>
    </form>`,
    status
  );
}

function urlLabel(value: string): string {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  } catch {
    return value;
  }
}

function htmlPage(title: string, body: string, status: number): Response {
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>
body{font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#18181b}
form{display:grid;gap:.5rem;margin-top:1.5rem}input,button{font:inherit;padding:.6rem}
button{background:#18181b;color:#fff;border:0;border-radius:.4rem;cursor:pointer}.error{color:#b91c1c}
code{overflow-wrap:anywhere}
</style></head><body><main>${body}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        // No form-action: browsers apply it to the redirect chain after the
        // POST, which would block the already-validated client callback.
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; script-src 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      },
    }
  );
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character
  );
}
