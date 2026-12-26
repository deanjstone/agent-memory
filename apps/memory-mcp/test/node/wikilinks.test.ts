// memory-mcp#120, Cairn rename phase 5: markdown links are the accepted form.
// Wikilinks are still found so the reconciler can reject the old form.
import { describe, expect, it } from "vitest";
import { markdownFileRefs, safeDecode, wikilinkRefs } from "../../src/utils/wikilinks.js";

describe("safeDecode", () => {
  it("decodes a valid percent-encoding and keeps a malformed one as written", () => {
    expect(safeDecode("A%20B")).toBe("A B");
    expect(safeDecode("bad%E0")).toBe("bad%E0");
  });
});

describe("wikilinkRefs", () => {
  it("returns each link with its body line and its target", () => {
    const refs = wikilinkRefs("First line.\nSee [[fact_alpha]] and [[project/beta|the beta]].\n");

    expect(refs).toEqual([
      { line: 2, raw: "[[fact_alpha]]", target: "fact_alpha" },
      { line: 2, raw: "[[project/beta|the beta]]", target: "project/beta" },
    ]);
  });

  it("drops the alias and the heading anchor from the target", () => {
    const refs = wikilinkRefs("[[fact_alpha#Setup|setup]] [[fact_alpha#Other]]");

    expect(refs.map((ref) => ref.target)).toEqual(["fact_alpha", "fact_alpha"]);
  });

  it("ignores links inside fenced code blocks and inline code", () => {
    const body = ["Example: `[[not_a_link]]`", "```", "[[also_not]]", "```", "Real [[real_one]]"].join("\n");

    expect(wikilinkRefs(body).map((ref) => ref.target)).toEqual(["real_one"]);
  });

  it("returns nothing for a body with no links", () => {
    expect(wikilinkRefs("Plain text, a [markdown](x) link and [[ ]] empty.")).toEqual([]);
  });
});

describe("markdownFileRefs", () => {
  it("returns the stem of a relative .md link, with its path and heading dropped", () => {
    const refs = markdownFileRefs("See [a](pattern_one.md) and [b](../SESSIONS/2026-11-02-x.md#decision).");

    expect(refs.map((ref) => ref.target)).toEqual(["pattern_one", "2026-11-02-x"]);
    expect(refs[0]).toEqual({ line: 1, raw: "[a](pattern_one.md)", target: "pattern_one" });
  });

  it("decodes a percent-encoded file name to the name the file is tracked by", () => {
    const refs = markdownFileRefs("See [x](../SOURCES/A%20B.md) and [y](../SOURCES/Terminal-Native%20Web%20Agents.md#top).");

    expect(refs.map((ref) => ref.target)).toEqual(["A B", "Terminal-Native Web Agents"]);
    expect(refs[0]).toEqual({ line: 1, raw: "[x](../SOURCES/A%20B.md)", target: "A B" });
  });

  it("keeps the raw stem when the encoding is malformed", () => {
    expect(markdownFileRefs("[x](bad%E0.md)").map((ref) => ref.target)).toEqual(["bad%E0"]);
  });

  it("ignores URLs, in-page anchors, images, non-.md targets and wikilinks", () => {
    const body = [
      "[web](https://example.com/a.md) [mail](mailto:reader.md) [top](#heading)",
      "![pic](diagram.md) [doc](notes.txt) [[wikilink_name]]",
    ].join("\n");

    expect(markdownFileRefs(body)).toEqual([]);
  });

  it("skips fenced code and inline code, and reports the line it sits on", () => {
    const body = ["Intro.", "```", "[in fence](ghost.md)", "```", "Use `[code](ghost.md)` here, then [real](real.md)."].join("\n");

    expect(markdownFileRefs(body)).toEqual([{ line: 5, raw: "[real](real.md)", target: "real" }]);
  });
});
