// The guard ADR-006 puts in front of an unattended delete. Its two properties
// are what make it usable: it ignores frontmatter, so context#149's unlocated
// frontmatter normaliser cannot manufacture refusals; and it agrees with what
// the mirror actually writes, so a row never mismatches its own file.
import { describe, expect, it } from "vitest";
import { hashMemoryBody } from "../../src/utils/contentHash.js";
import { readFrontmatter } from "../../src/utils/frontmatter.js";

describe("contentHash", () => {
  it("hashes a row's content and its mirror file's body to the same value", async () => {
    const content = "The body the store holds.";
    // writeContextMirror writes `content.trim() + "\n"` below the frontmatter.
    const file = `---\nname: pattern_x\ndescription: d\ntype: pattern\n---\n\n${content.trim()}\n`;

    expect(await hashMemoryBody(readFrontmatter(file).body)).toBe(await hashMemoryBody(content));
  });

  it("ignores frontmatter changes entirely", async () => {
    const body = "Unchanged body.\n";
    const before = `---\nname: pattern_x\ndescription: d\ntype: pattern\n---\n\n${body}`;
    const after = `---\nname: pattern_x\ndescription: d\ntype: pattern\nnode_type: memory\n---\n\n${body}`;

    expect(await hashMemoryBody(readFrontmatter(after).body)).toBe(
      await hashMemoryBody(readFrontmatter(before).body)
    );
  });

  it("detects a change to the body", async () => {
    expect(await hashMemoryBody("original")).not.toBe(await hashMemoryBody("rewritten"));
  });
});
