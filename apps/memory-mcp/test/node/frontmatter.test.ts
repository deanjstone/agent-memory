// argus#569: the one place memory-mcp splits a vault file's frontmatter from
// its body and reads keys out of it. Tested only through readFrontmatter — the
// six readers it replaced disagreed on exactly the cases below.
import { describe, expect, it } from "vitest";
import { quoteYamlScalarIfNeeded, readFrontmatter, unquoteYamlScalar } from "../../src/utils/frontmatter.js";
import { hashMemoryBody } from "../../src/utils/contentHash.js";
import { GOLDEN_FIXTURES, GOLDEN_HASHES } from "./fixtures/frontmatterGolden.js";

const crlf = (text: string) => text.replace(/\n/g, "\r\n");

const MIRROR_FILE =
  "---\nname: fact_disk\ndescription: \"quoted: value\"\ntype: fact\ntopic: homelab\n" +
  "applies_to:\n  - homelab\n  - git\noriginSessionId: abc\ntags:\n  - one\n  - two\n---\n\nFiled body.\n";

function snapshot(contents: string) {
  const fm = readFrontmatter(contents);
  return {
    body: fm.body,
    entries: fm.entries,
    name: fm.scalar("name"),
    description: fm.scalar("description"),
    type: fm.scalar("type"),
    appliesTo: fm.list("applies_to"),
  };
}

describe("readFrontmatter", () => {
  it("splits the body from the frontmatter block", () => {
    expect(readFrontmatter(MIRROR_FILE).body).toBe("\nFiled body.\n");
  });

  it("reads a top-level scalar exactly as written, quotes included", () => {
    const fm = readFrontmatter(MIRROR_FILE);
    expect(fm.scalar("name")).toBe("fact_disk");
    // Raw, not unquoted: the mirror writes this value back, and dropping the
    // quotes would change the file's bytes and its YAML meaning.
    expect(fm.scalar("description")).toBe('"quoted: value"');
  });

  it("returns null for an absent or empty key", () => {
    const fm = readFrontmatter("---\nname: x\napplies_to:\n---\n\nBody.\n");
    expect(fm.scalar("topic")).toBeNull();
    expect(fm.scalar("applies_to")).toBeNull();
  });

  it("falls back to the legacy nested metadata block when the top-level key is absent", () => {
    const nested = readFrontmatter("---\nname: x\nmetadata:\n  type: pattern\n  critical: true\n---\n\nB\n");
    expect(nested.scalar("type")).toBe("pattern");
    expect(nested.scalar("critical")).toBe("true");

    const both = readFrontmatter("---\nname: x\ntype: decision\nmetadata:\n  type: pattern\n---\n\nB\n");
    expect(both.scalar("type")).toBe("decision");
  });

  it("does not mistake a nested key for a top-level one", () => {
    const fm = readFrontmatter("---\ntags:\n  name: nested\n---\n\nB\n");
    expect(fm.scalar("name")).toBeNull();
  });

  describe("applies_to shapes", () => {
    it("reads a block list", () => {
      expect(readFrontmatter(MIRROR_FILE).list("applies_to")).toEqual(["homelab", "git"]);
    });

    it("reads a single-line scalar", () => {
      expect(readFrontmatter("---\napplies_to: all-repos\n---\n").list("applies_to")).toEqual(["all-repos"]);
    });

    it("reads an inline flow list", () => {
      expect(readFrontmatter("---\napplies_to: [argus, 'wsl2', \"git\"]\n---\n").list("applies_to")).toEqual([
        "argus",
        "wsl2",
        "git",
      ]);
    });

    it("strips quotes from a quoted scalar and block items", () => {
      expect(readFrontmatter("---\napplies_to: 'argus'\n---\n").list("applies_to")).toEqual(["argus"]);
      expect(readFrontmatter('---\napplies_to:\n  - "argus"\n---\n').list("applies_to")).toEqual(["argus"]);
    });

    it("reads nothing when the key is absent or empty", () => {
      expect(readFrontmatter("---\nname: x\n---\n").list("applies_to")).toEqual([]);
      expect(readFrontmatter("---\napplies_to:\nname: x\n---\n").list("applies_to")).toEqual([]);
    });

    it("stops a block list at the next key", () => {
      expect(readFrontmatter("---\napplies_to:\n  - argus\ntags:\n  - one\n---\n").list("applies_to")).toEqual([
        "argus",
      ]);
    });
  });

  describe("raw entries", () => {
    it("hands back every top-level key with its continuation lines, verbatim, in file order", () => {
      expect(readFrontmatter(MIRROR_FILE).entries).toEqual([
        { key: "name", text: "name: fact_disk" },
        { key: "description", text: 'description: "quoted: value"' },
        { key: "type", text: "type: fact" },
        { key: "topic", text: "topic: homelab" },
        { key: "applies_to", text: "applies_to:\n  - homelab\n  - git" },
        { key: "originSessionId", text: "originSessionId: abc" },
        { key: "tags", text: "tags:\n  - one\n  - two" },
      ]);
    });

    it("is empty when there is no frontmatter", () => {
      expect(readFrontmatter("Just prose.\n").entries).toEqual([]);
    });
  });

  describe("files without a usable frontmatter block", () => {
    it("treats a file with no frontmatter as all body", () => {
      const fm = readFrontmatter("Just prose.\nname: not a key\n");
      expect(fm.body).toBe("Just prose.\nname: not a key\n");
      expect(fm.scalar("name")).toBeNull();
    });

    it("treats an unterminated block as all body rather than throwing", () => {
      const malformed = "---\nname: pattern_x\nno closing fence\n";
      expect(readFrontmatter(malformed).body).toBe(malformed);
      expect(readFrontmatter(malformed).scalar("name")).toBeNull();
    });

    it("closes the block at the first line that is exactly ---", () => {
      const fm = readFrontmatter("---\nname: x\n---x\n----\n---\n\nAbove.\n\n---\n\nBelow.\n");
      expect(fm.body).toBe("\nAbove.\n\n---\n\nBelow.\n");
    });
  });

  describe("line endings", () => {
    it.each([
      ["a mirror file", MIRROR_FILE],
      ["a legacy nested file", "---\nname: x\nmetadata:\n  type: pattern\n---\n\nLine one.\nLine two.\n"],
      ["an inline-list file", "---\nname: x\napplies_to: [argus, git]\n---\n\nBody.\n"],
      ["a scalar-scope file", "---\nname: x\napplies_to: all-repos\n---\nBody.\n"],
      ["a file with no frontmatter", "Just prose.\nMore.\n"],
    ])("reads %s identically from CRLF and LF", (_label, lf) => {
      expect(snapshot(crlf(lf))).toEqual(snapshot(lf));
    });

    it("hashes a CRLF file's body the same as its LF twin", async () => {
      expect(await hashMemoryBody(readFrontmatter(crlf(MIRROR_FILE)).body)).toBe(
        await hashMemoryBody(readFrontmatter(MIRROR_FILE).body)
      );
    });
  });

  // The ADR-006 guard hashes this body. An LF file whose hash moved would read
  // as a hand edit to the reconciler, and every deletion of it would be refused.
  it.each(Object.keys(GOLDEN_FIXTURES))("splits %s to the body hashed before argus#569", async (name) => {
    expect(await hashMemoryBody(readFrontmatter(GOLDEN_FIXTURES[name]).body)).toBe(GOLDEN_HASHES[name]);
  });
});

// argus#819: the write side of `description`. A plain scalar is emitted as it is
// and a double-quoted one only when strict YAML would reject the plain form.
describe("quoteYamlScalarIfNeeded", () => {
  it.each([
    "Use pnpm, not npm - it's the house style (see issue 4)",
    "Colon at the end of a word:next",
    "50% of runs",
    "ends with a quote\"",
    "unicode — dashes and “quotes”",
  ])("leaves %j plain", (text) => {
    expect(quoteYamlScalarIfNeeded(text)).toBe(text);
  });

  it.each([
    ["Rule: always branch first", '"Rule: always branch first"'],
    ["ends with colon:", '"ends with colon:"'],
    ["*star", '"*star"'],
    ["&anchor", '"&anchor"'],
    ["!tag", '"!tag"'],
    ["'single", "\"'single\""],
    ['"Quoted" word', '"\\"Quoted\\" word"'],
    ["- list-looking", '"- list-looking"'],
    ["[flow] list", '"[flow] list"'],
    ["{flow} map", '"{flow} map"'],
    ["# comment-looking", '"# comment-looking"'],
    ["note #1 follows a space-hash", '"note #1 follows a space-hash"'],
    ["| block", '"| block"'],
    ["> folded", '"> folded"'],
    ["%directive", '"%directive"'],
    ["@reserved", '"@reserved"'],
    ["`reserved", '"`reserved"'],
    [" leading space", '" leading space"'],
    ["trailing space ", '"trailing space "'],
    ["two\nlines", '"two\\nlines"'],
    ["true", '"true"'],
    ["null", '"null"'],
    ["12", '"12"'],
    ["", '""'],
  ])("quotes %j", (text, quoted) => {
    expect(quoteYamlScalarIfNeeded(text)).toBe(quoted);
  });

  it("round-trips through unquoteYamlScalar", () => {
    for (const text of ['a\\b: "c"', "*x", "tab\there: y", "plain"]) {
      expect(unquoteYamlScalar(quoteYamlScalarIfNeeded(text))).toBe(text);
    }
  });
});

describe("unquoteYamlScalar", () => {
  it.each([
    ["plain text", "plain text"],
    ['"double: quoted"', "double: quoted"],
    ['"esc \\" and \\\\"', 'esc " and \\'],
    ["'single: quoted'", "single: quoted"],
    ["'it''s'", "it's"],
    ['"unterminated', '"unterminated'],
  ])("reads %j as %j", (raw, text) => {
    expect(unquoteYamlScalar(raw)).toBe(text);
  });

  it("falls back to the inner text for a YAML-only escape JSON cannot read", () => {
    expect(unquoteYamlScalar('"esc\\e[0m"')).toBe("esc\\e[0m");
  });
});
