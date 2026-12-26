// Validation for the `applies_to` scope list (argus#268).
//
// appliesToSchema is the one interface for the list: tools/memory.ts hands it to
// memory_remember, and the tests exercise it directly (argus#571 — the list
// rules used to be written twice, once here and once in the tool). It has to
// be importable from the Worker bundle as well as stdio, so this file depends
// on zod alone and touches neither the filesystem nor a data layer.
import { z } from "zod";
import {
  APPLIES_TO_BROAD_DOMAINS,
  MAX_APPLIES_TO_SCOPES,
  MAX_APPLIES_TO_SCOPE_LENGTH,
} from "../constants.js";

// THE VALIDATION RULE, and why it is this and not something stricter.
//
// A scope is accepted if it is either (a) one of the broad domains in
// APPLIES_TO_BROAD_DOMAINS, or (b) a plausible repo name. "Plausible" is a
// shape check, not an existence check: this code runs on the write path, in a
// CF Worker as well as in stdio, so it has no repo list to check against and
// must not acquire one — a validator that needed the network or ~/repos to
// decide would fail closed on a machine that has neither and silently drop
// scope information.
//
// The shape is GitHub's own repo-name character set narrowed to lowercase:
// starts and ends alphanumeric, with dots, hyphens and underscores allowed
// between. Lowercase-only matches how `key` is normalised and how `tags` are
// constrained, and it is what makes the field matchable at all — "Argus" and
// "argus" naming the same repo would defeat the SessionStart lookup this field
// exists to serve.
//
// What this deliberately does NOT catch: a near-miss of a broad domain. "wsl"
// or "all-repo" are shaped exactly like repo names and are accepted as such.
// Distinguishing a typo from a genuinely new repo is not decidable here, and
// the alternative — a closed allowlist of repos — is the thing that would make
// this field unusable the day a repo is created. The check that matters is the
// one that rejects prose ("all repos", "the WSL2 box"), which is the failure
// mode the corpus actually exhibits: 3 of 120 files carried this as a
// sentence rather than a value.
const REPO_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

const BROAD_DOMAINS: ReadonlySet<string> = new Set(APPLIES_TO_BROAD_DOMAINS);

export function isBroadDomain(scope: string): boolean {
  return BROAD_DOMAINS.has(scope);
}

export function isValidAppliesToScope(scope: string): boolean {
  if (scope.length === 0 || scope.length > MAX_APPLIES_TO_SCOPE_LENGTH) return false;
  if (isBroadDomain(scope)) return true;
  return REPO_NAME_PATTERN.test(scope);
}

/** Human-readable reason a scope was rejected, or null when it is valid. */
export function appliesToScopeError(scope: string): string | null {
  if (isValidAppliesToScope(scope)) return null;
  return (
    `"${scope}" is not a valid applies_to scope — use a broad domain ` +
    `(${APPLIES_TO_BROAD_DOMAINS.join(", ")}) or a repo name ` +
    `(lowercase alphanumeric with . _ -, starting and ending alphanumeric, ` +
    `max ${MAX_APPLIES_TO_SCOPE_LENGTH} chars)`
  );
}

// Rejecting rather than coercing is the whole point of the field existing: the
// 3 files that carried this as prose were each individually readable and
// collectively unqueryable, and a validator that quietly accepted "the WSL2
// box" would reproduce that. A scope that cannot be parsed is a caller mistake
// with a silent failure mode — the memory would still be written, and would
// simply never be found by the scope lookup — so it is surfaced at the point
// it is made.
//
// `.min(1)`: omit the field to leave it unset. The column is nullable so that
// "no scope stated" has its own representation, and accepting `[]` would write
// a second, indistinguishable one.
export const appliesToSchema = z
  .array(
    z
      .string()
      .max(MAX_APPLIES_TO_SCOPE_LENGTH)
      // superRefine rather than refine so the rejected value can be named in
      // the message. "applies_to[2] is invalid" is not actionable when the
      // caller passed six scopes; "\"the WSL2 box\" is not a valid scope" is.
      .superRefine((scope, ctx) => {
        const error = appliesToScopeError(scope);
        if (error) ctx.addIssue({ code: "custom", message: error });
      })
  )
  .min(1, "applies_to must name at least one scope — omit it entirely to leave it unset")
  // The cap is a refinement, not `.max()`: under zod 4.6 a failed `.max()` stops the
  // array before its elements are checked, so an invalid scope past the cap went
  // unreported (memory-mcp#128). `when` keeps this refinement running after element
  // issues, so the agent sees the bad scope and the cap together.
  .superRefine(
    (scopes, ctx) => {
      if (scopes.length <= MAX_APPLIES_TO_SCOPES) return;
      ctx.addIssue({
        code: "too_big",
        origin: "array",
        maximum: MAX_APPLIES_TO_SCOPES,
        inclusive: true,
        message: `Too big: expected array to have <=${MAX_APPLIES_TO_SCOPES} items`,
      });
    },
    { when: () => true },
  )
  // The cap stays advertised in the tool's JSON input schema, though it is no longer
  // a `.max()` check.
  .meta({ maxItems: MAX_APPLIES_TO_SCOPES })
  .transform((scopes) => [...new Set(scopes)]); // deduplicate, order preserved
