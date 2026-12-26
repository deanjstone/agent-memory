import { describe, expect, it } from "vitest";

import { ALL_TOOLS, READ_ONLY_TOOLS, TOOL_INPUTS } from "../src/tools";
import toolsListBefore from "./fixtures/tools-list-before.json";

type Property = {
  type?: string;
  minimum?: number;
  maximum?: number;
  enum?: string[];
  format?: string;
  default?: unknown;
  description?: string;
};

type AdvertisedSchema = { properties?: Record<string, Property>; required?: string[] };

function sampleValue(property: Property): unknown {
  if (property.enum) return property.enum[0];
  if (property.type === "number") return property.minimum ?? 1;
  if (property.format === "uri") return "https://x.com/someone/status/1";
  return "sample";
}

/**
 * The advertised `tools/list` schema is what a client reads to decide what to
 * send; the Zod parser is what the server enforces. These tests probe the
 * parser with values on and just past every advertised bound, so they fail if
 * the two ever disagree — whichever side drifted.
 */
describe.each(ALL_TOOLS.map((tool) => [tool.name, tool] as const))(
  "%s: advertised schema matches the parser",
  (name, tool) => {
    const parser = TOOL_INPUTS[name as keyof typeof TOOL_INPUTS];
    const advertised = tool.inputSchema as AdvertisedSchema;
    const properties = advertised.properties ?? {};
    const required = advertised.required ?? [];
    const minimalInput = Object.fromEntries(
      required.map((key) => [key, sampleValue(properties[key])])
    );
    const withValue = (key: string, value: unknown) => ({ ...minimalInput, [key]: value });

    it("has a parser", () => {
      expect(parser).toBeDefined();
    });

    it("advertises exactly the parser's properties", () => {
      expect(Object.keys(properties).sort()).toEqual(Object.keys(parser.shape).sort());
    });

    it("accepts the minimal input built from the advertised required list", () => {
      expect(parser.safeParse(minimalInput).success).toBe(true);
    });

    it.each(required)("rejects input missing required %s", (key) => {
      const { [key]: _omitted, ...rest } = minimalInput;
      expect(parser.safeParse(rest).success).toBe(false);
    });

    const optional = Object.keys(properties).filter((key) => !required.includes(key));

    it.each(optional)("fills omitted %s with the advertised default", (key) => {
      const parsed = parser.parse(minimalInput) as Record<string, unknown>;
      expect(parsed[key]).toEqual(properties[key].default);
    });

    it.each(Object.keys(properties))("enforces the advertised bounds of %s", (key) => {
      const property = properties[key];
      if (property.type === "number") {
        expect(parser.safeParse(withValue(key, "1")).success, "accepts a string").toBe(false);
        const low = property.minimum ?? -1e9;
        const high = property.maximum ?? 1e9;
        expect(parser.safeParse(withValue(key, low)).success, `rejects ${low}`).toBe(true);
        expect(parser.safeParse(withValue(key, high)).success, `rejects ${high}`).toBe(true);
        if (property.minimum !== undefined) {
          expect(parser.safeParse(withValue(key, low - 1)).success, `accepts ${low - 1}`).toBe(false);
        }
        if (property.maximum !== undefined) {
          expect(parser.safeParse(withValue(key, high + 1)).success, `accepts ${high + 1}`).toBe(false);
        }
      }
      if (property.enum) {
        for (const member of property.enum) {
          expect(parser.safeParse(withValue(key, member)).success, `rejects ${member}`).toBe(true);
        }
        expect(parser.safeParse(withValue(key, "not-a-member")).success).toBe(false);
      }
      if (property.format === "uri") {
        expect(parser.safeParse(withValue(key, "not a url")).success).toBe(false);
      }
      if (property.type === "boolean") {
        expect(parser.safeParse(withValue(key, true)).success).toBe(true);
        expect(parser.safeParse(withValue(key, false)).success).toBe(true);
        expect(parser.safeParse(withValue(key, "yes")).success).toBe(false);
      }
    });
  }
);

/**
 * `fixtures/tools-list-before.json` is `READ_ONLY_TOOLS` as it was hand-written
 * before the JSON Schema was derived from Zod (#576). Back then defaults lived
 * only in description text — "(default 50)" — so they are compared against that.
 */
describe("derived tools/list against the hand-written surface it replaced", () => {
  const before = toolsListBefore as Array<{ name: string; inputSchema: AdvertisedSchema }>;
  const after = new Map(READ_ONLY_TOOLS.map((tool) => [tool.name, tool.inputSchema as AdvertisedSchema]));

  it("lists the same tools in the same order", () => {
    expect(READ_ONLY_TOOLS.map((tool) => tool.name)).toEqual(before.map((tool) => tool.name));
  });

  it.each(before.map((tool) => [tool.name, tool.inputSchema] as const))(
    "%s keeps its types, bounds, enums, required list and defaults",
    (name, beforeSchema) => {
      const afterSchema = after.get(name)!;
      expect(afterSchema.required ?? []).toEqual(beforeSchema.required ?? []);
      expect(Object.keys(afterSchema.properties ?? {})).toEqual(
        Object.keys(beforeSchema.properties ?? {})
      );

      for (const [key, was] of Object.entries(beforeSchema.properties ?? {})) {
        const now = afterSchema.properties![key];
        expect({ type: now.type, minimum: now.minimum, maximum: now.maximum, enum: now.enum }).toEqual(
          { type: was.type, minimum: was.minimum, maximum: was.maximum, enum: was.enum }
        );
        const documentedDefault = was.description?.match(/\(default ([^)]+)\)/)?.[1];
        const expectedDefault =
          documentedDefault === undefined || was.type !== "number"
            ? documentedDefault
            : Number(documentedDefault);
        expect(now.default, `${name}.${key} default`).toEqual(expectedDefault);
      }
    }
  );
});
