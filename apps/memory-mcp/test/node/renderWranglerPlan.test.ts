import { describe, expect, it } from "vitest";
import {
  placeholderKeys,
  renderTemplate,
  resolveValues,
  routeAndZone,
  type Exec,
} from "../../scripts/renderWranglerPlan.js";

// memory-mcp/16: wrangler.jsonc holds `@@MEMORY_MCP_<KEY>@@` placeholders, never a value. The
// render step fills them from the environment, or from Bitwarden Secrets Manager by key name.

const D1_KEY = "MEMORY_MCP_D1_DATABASE_ID";
const D1_VALUE = "11111111-2222-4333-8444-555555555555";

const listing = (rows: { key: string; value: string }[]): Exec => async (file, args) => {
  expect([file, ...args]).toEqual(["bws", "secret", "list", "--output", "json"]);
  return JSON.stringify(rows.map((row, index) => ({ id: `id-${index}`, projectId: "p", ...row })));
};

const unreachable: Exec = async () => {
  throw new Error("bws must not run when the environment holds every value");
};

describe("placeholderKeys", () => {
  it("lists each placeholder once, in order of first use", () => {
    const template = `"a": "@@MEMORY_MCP_A@@", "b": "@@MEMORY_MCP_B@@", "again": "@@MEMORY_MCP_A@@"`;
    expect(placeholderKeys(template)).toEqual(["MEMORY_MCP_A", "MEMORY_MCP_B"]);
  });

  it("ignores text that only looks like a placeholder", () => {
    expect(placeholderKeys(`"@@lower@@ @@ @@X_@ @@1BAD@@"`)).toEqual([]);
  });
});

describe("routeAndZone", () => {
  it("builds the route pattern from the link registry's memory MCP URL and the zone from its cookie domain", () => {
    expect(routeAndZone("https://memory.example.com/mcp\n", ".example.com\n")).toEqual({
      route: "memory.example.com/*",
      zone: "example.com",
    });
  });

  it("refuses a URL that is not https or not a URL, and an empty domain", () => {
    expect(() => routeAndZone("http://memory.example.com/mcp", ".example.com")).toThrow(/https/);
    expect(() => routeAndZone("not a url", ".example.com")).toThrow(/URL/);
    expect(() => routeAndZone("https://memory.example.com/mcp", ".")).toThrow(/empty/);
  });
});

describe("renderTemplate", () => {
  it("fills every placeholder and leaves the rest of the file as it was", () => {
    const template = `// comment\n{ "database_id": "@@${D1_KEY}@@", "name": "x" }\n`;
    expect(renderTemplate(template, { [D1_KEY]: D1_VALUE })).toBe(
      `// comment\n{ "database_id": "${D1_VALUE}", "name": "x" }\n`,
    );
  });

  it("escapes a value for a JSON string, so a quote cannot break the file", () => {
    expect(renderTemplate(`"@@${D1_KEY}@@"`, { [D1_KEY]: 'a"b\\c' })).toBe(`"a\\"b\\\\c"`);
  });

  it("refuses a placeholder with no value, naming the key and never a value", () => {
    expect(() => renderTemplate(`"@@${D1_KEY}@@"`, {})).toThrow(D1_KEY);
  });
});

describe("resolveValues", () => {
  it("takes a value from the environment without calling bws", async () => {
    const found = await resolveValues([D1_KEY], { [D1_KEY]: D1_VALUE }, unreachable);
    expect(found).toEqual({ [D1_KEY]: D1_VALUE });
  });

  it("reads a value the environment lacks from Secrets Manager by key", async () => {
    const found = await resolveValues(
      [D1_KEY],
      {},
      listing([
        { key: "OTHER", value: "no" },
        { key: D1_KEY, value: D1_VALUE },
      ]),
    );
    expect(found).toEqual({ [D1_KEY]: D1_VALUE });
  });

  it("names a key that Secrets Manager does not hold, never printing a value", async () => {
    const error = await resolveValues([D1_KEY], {}, listing([{ key: "OTHER", value: "secret-value" }])).catch(
      (caught: Error) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(D1_KEY);
    expect((error as Error).message).not.toContain("secret-value");
  });

  it("refuses a key present twice, since it cannot know which one is meant", async () => {
    await expect(
      resolveValues(
        [D1_KEY],
        {},
        listing([
          { key: D1_KEY, value: D1_VALUE },
          { key: D1_KEY, value: "other" },
        ]),
      ),
    ).rejects.toThrow(/more than once/);
  });

  it("says Secrets Manager could not be read when bws fails, without echoing its output", async () => {
    const failing: Exec = async () => {
      throw new Error("bws: token 0.abc123 rejected");
    };
    const error = (await resolveValues([D1_KEY], {}, failing).catch((caught: Error) => caught)) as Error;
    expect(error.message).toMatch(/BWS_ACCESS_TOKEN/);
    expect(error.message).not.toContain("0.abc123");
  });

  it("refuses a multi-line value", async () => {
    await expect(resolveValues([D1_KEY], { [D1_KEY]: "a\nb" }, unreachable)).rejects.toThrow(D1_KEY);
  });
});
