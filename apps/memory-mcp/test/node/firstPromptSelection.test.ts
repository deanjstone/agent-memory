// memory-mcp#116: the first-prompt hook shows the critical memories, then a reviewed set of pinned
// memories, then the most recent ones, within one total of 20. The selection and the pins parsing are
// plain .mjs (the hook imports them, and a hook cannot import the TypeScript source), so they are tested here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs with no type declarations
import { loadPinnedKeys, parsePinnedKeys, selectFirstPromptMemories } from "../../scripts/first-prompt-selection.mjs";

type Row = { key: string; tags: string[]; updated_at: string };
const row = (key: string, tags: string[] = ["fact"]): Row => ({ key, tags, updated_at: "2026-12-01T00:00:00Z" });
const keysOf = (rows: Row[]) => rows.map((memory) => memory.key);
const range = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => row(`${prefix}-${index}`));

describe("parsePinnedKeys", () => {
  it("returns the pin keys in file order, without repeats", () => {
    const text = JSON.stringify({
      pins: [{ key: "fact/a", why: "x" }, { key: "fact/b", why: "y" }, { key: "fact/a", why: "again" }],
    });
    expect(parsePinnedKeys(text)).toEqual(["fact/a", "fact/b"]);
  });

  it("throws on text that is not JSON, a file with no pins array, or a pin with no key", () => {
    expect(() => parsePinnedKeys("{not json")).toThrow();
    expect(() => parsePinnedKeys(JSON.stringify({ pinned: [] }))).toThrow(/"pins" array/);
    expect(() => parsePinnedKeys(JSON.stringify({ pins: [{ why: "no key" }] }))).toThrow(/non-empty "key"/);
    expect(() => parsePinnedKeys(JSON.stringify({ pins: [{ key: "  " }] }))).toThrow(/non-empty "key"/);
  });
});

describe("loadPinnedKeys", () => {
  it("falls back to no pins, with the reason, when the file cannot be read", () => {
    const result = loadPinnedKeys(() => {
      throw new Error("ENOENT: no such file");
    });
    expect(result.keys).toEqual([]);
    expect(result.error).toMatch(/ENOENT/);
  });

  it("returns the keys when the file reads and parses", () => {
    const result = loadPinnedKeys(() => JSON.stringify({ pins: [{ key: "fact/a" }] }));
    expect(result).toEqual({ keys: ["fact/a"] });
  });
});

describe("selectFirstPromptMemories", () => {
  it("with no pins, shows the critical memories then the most recent up to 20 (the old behaviour)", () => {
    const critical = range(3, "crit");
    const recent = range(30, "recent");
    const selected = selectFirstPromptMemories({ critical, pinned: [], recent, cap: 20 });
    expect(keysOf(selected.critical)).toEqual(keysOf(critical));
    expect(selected.pinned).toEqual([]);
    expect(keysOf(selected.recent)).toEqual(keysOf(recent.slice(0, 17)));
  });

  it("puts pinned memories after critical and before recent, and fills the rest with recent", () => {
    const critical = [row("crit-0")];
    const pinned = [row("pin-0"), row("pin-1")];
    const recent = [row("recent-0"), row("recent-1")];
    const selected = selectFirstPromptMemories({ critical, pinned, recent, cap: 20 });
    expect(keysOf(selected.critical)).toEqual(["crit-0"]);
    expect(keysOf(selected.pinned)).toEqual(["pin-0", "pin-1"]);
    expect(keysOf(selected.recent)).toEqual(["recent-0", "recent-1"]);
  });

  it("excludes stale memories from critical, pinned, and recent sections", () => {
    const selected = selectFirstPromptMemories({
      critical: [{ key: "old-critical", status: "superseded" }, { key: "critical" }],
      pinned: [{ key: "old-pin", stale_after: "2020-01-01" }, { key: "pin" }],
      recent: [{ key: "old-recent", status: "stale" }, { key: "recent" }],
      cap: 20,
    });
    expect([...selected.critical, ...selected.pinned, ...selected.recent].map((memory) => memory.key)).toEqual([
      "critical",
      "pin",
      "recent",
    ]);
  });

  it("shows a memory once: a pin that is also critical stays in the critical section, and a recent duplicate of a pin is dropped", () => {
    const critical = [row("shared")];
    const pinned = [row("shared"), row("pin-only")];
    const recent = [row("pin-only"), row("recent-only")];
    const selected = selectFirstPromptMemories({ critical, pinned, recent, cap: 20 });
    expect(keysOf(selected.critical)).toEqual(["shared"]);
    expect(keysOf(selected.pinned)).toEqual(["pin-only"]);
    expect(keysOf(selected.recent)).toEqual(["recent-only"]);
  });

  it("keeps the total at the cap, so recent memories give way to pins and critical ones", () => {
    const critical = range(3, "crit");
    const pinned = range(4, "pin");
    const recent = range(30, "recent");
    const selected = selectFirstPromptMemories({ critical, pinned, recent, cap: 20 });
    const total = selected.critical.length + selected.pinned.length + selected.recent.length;
    expect(total).toBe(20);
    expect(selected.recent).toHaveLength(13);
  });

  it("never shows more pins than the cap allows, even with a long pin list", () => {
    const pinned = range(25, "pin");
    const selected = selectFirstPromptMemories({ critical: [], pinned, recent: range(5, "recent"), cap: 20 });
    expect(selected.pinned).toHaveLength(20);
    expect(selected.recent).toEqual([]);
  });

  it("skips a pin the store does not have (the caller only passes rows it found)", () => {
    const selected = selectFirstPromptMemories({ critical: [], pinned: [row("found")], recent: [], cap: 20 });
    expect(keysOf(selected.pinned)).toEqual(["found"]);
  });
});

describe("shipped pins file", () => {
  it("lists a few pins, each with the reason it is there", () => {
    const text = readFileSync(new URL("../../scripts/first-prompt-pins.json", import.meta.url), "utf8");
    const keys = parsePinnedKeys(text);
    expect(keys.length).toBeGreaterThanOrEqual(1);
    expect(keys.length).toBeLessThanOrEqual(5);
    const parsed = JSON.parse(text) as { pins: { key: string; why?: string }[] };
    for (const pin of parsed.pins) {
      expect(pin.why, `pin ${pin.key} needs a why`).toEqual(expect.stringMatching(/\S/));
    }
  });
});
