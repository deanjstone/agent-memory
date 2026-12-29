/**
 * How a vault link is written. The vault moves from `[[SOURCES/x]]` wikilinks to
 * file-relative markdown links, `[text](../SOURCES/x.md)` (context#426, argus#1128).
 * Readers accept both. The writers were held on `wikilink` until the vault's conversion
 * landed (context#432), because the vault's lint blocks a markdown link to a vault file
 * while the rule is still the wikilink one. The cutover is the one-line change of
 * `LINK_STYLE` to `markdown`, made in the same window as the vault's.
 */
export type LinkStyle = "wikilink" | "markdown";

export const LINK_STYLE: LinkStyle = "markdown";

/**
 * Percent-encode a vault path the way the vault's own `markdown_link` writer does
 * (`urllib.parse.quote(path, safe="/")`): every segment kept printable, `/` kept.
 * Spaces, brackets, parentheses, `%` and `#` must be encoded or the link breaks.
 */
export function encodeLinkPath(path: string): string {
  return path
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join("/");
}

/**
 * Decode a percent-encoded link path back to the vault path used in memory entries.
 * A bare `%` that starts no valid escape (`60-90%%20less`) is escaped first, so the
 * stored link repairs to the file name it was meant for instead of being kept encoded.
 */
export function decodeLinkPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    const escapedBarePercents = path.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
    try {
      return decodeURIComponent(escapedBarePercents);
    } catch {
      // Not repairable (for example a lone UTF-8 byte): keep the path as stored.
      return path;
    }
  }
}
