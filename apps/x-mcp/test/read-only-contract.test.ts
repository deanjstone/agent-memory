import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "../src");

function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}

function filesMatching(pattern: RegExp): string[] {
  return sources()
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(SRC, file))
    .sort();
}

/**
 * Names are not enough: a write could arrive inside an existing tool. These
 * pin the two places a write can come from, so a new one fails here and has to
 * be justified in this file.
 *
 * The vault write the `save_post` tool performs goes through ingest/publish.ts
 * only, behind `assertSaveWrites`; save-post.ts, tools.ts and mcp.ts touch no
 * filesystem write API themselves.
 */
describe("what can write", () => {
  it("only these modules write to the filesystem", () => {
    const writes = /\b(writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|rm|rmSync|mkdir|mkdirSync|copyFile|createWriteStream)\s*\(/;

    expect(filesMatching(writes)).toEqual([
      "auth-store.ts", // the imported X session, 0600
      "chromium-cookies.ts", // a private temp copy of the cookie DB, for import-cookies
      "cli.ts", // `bookmarks --out`
      "ingest/publish.ts", // the vault, publish-then-reveal
    ]);
  });

  it("only these modules drive the page with input (tabs and popups, never a post's like, repost, reply, bookmark or follow control)", () => {
    const input = /\.(click|fill|type|press|check|uncheck|selectOption|setInputFiles|dispatchEvent|tap)\s*\(|\bkeyboard\./;

    expect(filesMatching(input)).toEqual([
      "scrapers/bookmarks-scraper.ts", // the Bookmarks tab
      "scrapers/timeline-scraper.ts", // the For you / Following tab
      "scrapers/utils.ts", // dismiss cookie and sign-in popups
    ]);
  });

  it("sends no request to X other than navigation", () => {
    const request = /\b(page|context)\.request\b|\.route\(|method:\s*["'](POST|PUT|PATCH|DELETE)["']/;

    expect(filesMatching(request)).toEqual([]);
  });
});
