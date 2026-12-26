// argus#790: the fingerprint that binds an OAuth grant to the MCP_AUTH_TOKEN
// it was signed in with. It is stored in the grant's props, so it must never
// be, or carry, the token itself.
import { describe, expect, it } from "vitest";
import { credentialFingerprint, grantMatchesCredential } from "../../src/oauth/grantBinding.js";

const VALUE = "0123456789abcdef".repeat(4);

describe("credentialFingerprint (argus#790)", () => {
  it("is 16 lowercase hex characters", async () => {
    expect(await credentialFingerprint(VALUE)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is stable for one token and differs between tokens", async () => {
    expect(await credentialFingerprint(VALUE)).toBe(await credentialFingerprint(VALUE));
    expect(await credentialFingerprint(VALUE)).not.toBe(await credentialFingerprint(`${VALUE}0`));
  });

  it("never equals or contains the token", async () => {
    for (const token of [VALUE, "short", "a".repeat(16), "0123456789abcdef"]) {
      const fingerprint = await credentialFingerprint(token);
      expect(fingerprint).not.toBe(token);
      expect(fingerprint.includes(token)).toBe(false);
      expect(token.includes(fingerprint)).toBe(false);
    }
  });
});

describe("grantMatchesCredential (argus#790)", () => {
  it("matches a grant fingerprinted with the current token", async () => {
    const props = { sub: "owner", clientId: "c", credentialFingerprint: await credentialFingerprint(VALUE) };
    expect(await grantMatchesCredential(props, VALUE)).toBe(true);
  });

  it("refuses a grant fingerprinted with an earlier token", async () => {
    const props = { sub: "owner", clientId: "c", credentialFingerprint: await credentialFingerprint("old-token") };
    expect(await grantMatchesCredential(props, VALUE)).toBe(false);
  });

  it("treats a grant issued before fingerprints existed as revoked", async () => {
    expect(await grantMatchesCredential({ sub: "owner", clientId: "c" }, VALUE)).toBe(false);
    expect(await grantMatchesCredential(undefined, VALUE)).toBe(false);
    expect(await grantMatchesCredential({ credentialFingerprint: 42 }, VALUE)).toBe(false);
  });

  it("refuses every grant when no token is configured", async () => {
    const props = { credentialFingerprint: await credentialFingerprint(VALUE) };
    expect(await grantMatchesCredential(props, undefined)).toBe(false);
    expect(await grantMatchesCredential(props, "")).toBe(false);
  });
});
