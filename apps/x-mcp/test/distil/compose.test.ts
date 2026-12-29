import { describe, expect, it } from "vitest";

import { BODY_BUDGET_BYTES, fitBody, parseBody, renderBody } from "../../src/distil/compose";
import { decodeLinkPath, LINK_STYLE } from "../../src/link-style";

const entry = (n: number, gist = "a reasonably long gist about what the post said, in one line") => ({
  link: `SOURCES/x_someone_${1000 + n}`,
  gist,
});

describe("renderBody / parseBody", () => {
  it("round-trips title, summary and entries in the wikilink style", () => {
    const body = renderBody({ title: "Example Topic", summary: "Describes.", entries: [entry(1, "@a, 2026-10-30: x"), entry(2, "")] }, "wikilink");
    expect(body).toBe(
      "# Example Topic\n\nDescribes.\n\n## Posts\n\n- [[SOURCES/x_someone_1001]] — @a, 2026-10-30: x\n- [[SOURCES/x_someone_1002]]\n",
    );
    expect(parseBody(body)).toEqual({
      title: "Example Topic",
      summary: "Describes.",
      entries: [entry(1, "@a, 2026-10-30: x"), entry(2, "")],
    });
  });
});

describe("fitBody", () => {
  it("keeps everything when the page is under budget", () => {
    const result = fitBody({ title: "T", summary: "S", entries: [entry(1), entry(2)] });
    expect(result.fits).toBe(true);
    expect(result.body).toContain("a reasonably long gist");
  });

  it("drops the oldest gists first, never a link, to get under budget", () => {
    const entries = Array.from({ length: 40 }, (_, n) => entry(n));
    const result = fitBody({ title: "T", summary: "S", entries });

    expect(Buffer.byteLength(result.body)).toBeLessThanOrEqual(BODY_BUDGET_BYTES);
    expect(result.fits).toBe(true);
    for (const e of entries) expect(result.body).toContain(`](../${e.link}.md)`);
    const lines = result.body.split("\n").filter((l) => l.startsWith("- "));
    expect(lines[0]).not.toContain("—");
    expect(lines.at(-1)).toContain("—");
  });

  it("reports no fit when the links alone exceed the budget", () => {
    const entries = Array.from({ length: 200 }, (_, n) => entry(n, ""));
    const result = fitBody({ title: "T", summary: "S", entries });
    expect(result.fits).toBe(false);
  });
});

describe("markdown links (argus#1128, context#426)", () => {
  it("writes markdown links since the vault's cutover flipped the style", () => {
    expect(LINK_STYLE).toBe("markdown");
  });

  it("renders a file-relative markdown link with the post's title, or its file stem", () => {
    const body = renderBody(
      {
        title: "Example Topic",
        summary: "Describes.",
        entries: [{ ...entry(1, "@a, 2026-10-30: x"), title: "Post by @a: hooks [wip]" }, entry(2, "")],
      },
      "markdown",
    );
    expect(body).toBe(
      "# Example Topic\n\nDescribes.\n\n## Posts\n\n" +
        "- [Post by @a: hooks \\[wip\\]](../SOURCES/x_someone_1001.md) — @a, 2026-10-30: x\n" +
        "- [x_someone_1002](../SOURCES/x_someone_1002.md)\n",
    );
  });

  it("round-trips markdown entries, keeping the title text", () => {
    const entries = [{ ...entry(1, "@a: x"), title: "Post by @a: hooks" }, { ...entry(2, ""), title: "x_someone_1002" }];
    const body = renderBody({ title: "T", summary: "S", entries }, "markdown");
    expect(parseBody(body).entries).toEqual(entries);
  });

  it("percent-encodes a source path with spaces, brackets, percent or hash and decodes it on parse", () => {
    const link = "SOURCES/Why memory isn't a plugin (it's the harness) #1 100% [draft]";
    const body = renderBody({ title: "T", summary: "S", entries: [{ link, gist: "g" }] }, "markdown");
    expect(body).toContain(
      "](../SOURCES/Why%20memory%20isn%27t%20a%20plugin%20%28it%27s%20the%20harness%29%20%231%20100%25%20%5Bdraft%5D.md)",
    );
    expect(parseBody(body).entries).toEqual([{ link, gist: "g", title: "Why memory isn't a plugin (it's the harness) #1 100% [draft]" }]);
  });

  it("parses both forms in one page, so a half-converted page keeps every link", () => {
    const page = "# T\n\nS\n\n## Posts\n\n- [[SOURCES/x_a_1]] — old\n- [A post](../SOURCES/x_b_2.md#top) — new\n- [C](SOURCES/x_c_3.md)\n";
    expect(parseBody(page).entries.map((e) => e.link)).toEqual(["SOURCES/x_a_1", "SOURCES/x_b_2", "SOURCES/x_c_3"]);
  });

  it("fits to budget in markdown too, never dropping a link", () => {
    const entries = Array.from({ length: 40 }, (_, n) => entry(n));
    const result = fitBody({ title: "T", summary: "S", entries }, BODY_BUDGET_BYTES, "markdown");
    expect(result.fits).toBe(true);
    for (const e of entries) expect(result.body).toContain(`](../${e.link}.md)`);
  });
});

describe("a stored link with a bare percent sign (agent-memory#22)", () => {
  const stored = [
    "# Caveman",
    "",
    "Summary.",
    "",
    "## Posts",
    "",
    "- [Caveman save](../SOURCES/x_someone_2/60-90%%20less.md) — a gist",
  ].join("\n");

  it("decodes a bare percent sign beside encoded spaces to the vault path", () => {
    expect(decodeLinkPath("SOURCES/x_someone_2/60-90%%20less")).toBe("SOURCES/x_someone_2/60-90% less");
  });

  it("reads the line as one entry and writes it back as one correct link", () => {
    const body = parseBody(stored);
    expect(body.entries).toEqual([{ link: "SOURCES/x_someone_2/60-90% less", title: "Caveman save", gist: "a gist" }]);

    const rewritten = renderBody(body, "markdown");
    const linkLines = rewritten.split("\n").filter((line) => line.includes("](../"));
    expect(linkLines).toEqual(["- [Caveman save](../SOURCES/x_someone_2/60-90%25%20less.md) — a gist"]);
  });

  it("keeps links that decode today exactly as before", () => {
    expect(decodeLinkPath("SOURCES/x_someone_2/plain%20name")).toBe("SOURCES/x_someone_2/plain name");
  });
});
