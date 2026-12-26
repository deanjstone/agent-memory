// argus#790: binds each OAuth grant to the owner credential it was signed in
// with, so rotating the credential revokes every grant without a manual step.
// A grant's props carry a fingerprint of the credential, never the credential:
// the first 16 hex characters of HMAC-SHA256(key = credential, "grant-fingerprint").
// The props are encrypted at rest by the provider; the fingerprint is truncated
// anyway, so even decrypted props say nothing usable about the credential.
import { timingSafeEqual } from "../utils/bearerAuth.js";

const FINGERPRINT_MESSAGE = "grant-fingerprint";
const FINGERPRINT_HEX_LENGTH = 16;

export async function credentialFingerprint(credential: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(credential), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(FINGERPRINT_MESSAGE)));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, FINGERPRINT_HEX_LENGTH);
}

/**
 * Whether a grant's props were issued under `credential`. A grant with no
 * fingerprint predates argus#790 and is treated as revoked, as is every grant
 * when no credential is configured.
 */
export async function grantMatchesCredential(props: unknown, credential: string | undefined): Promise<boolean> {
  if (!credential) return false;
  const stored = (props as { credentialFingerprint?: unknown } | null | undefined)?.credentialFingerprint;
  if (typeof stored !== "string") return false;
  return timingSafeEqual(stored, await credentialFingerprint(credential));
}
