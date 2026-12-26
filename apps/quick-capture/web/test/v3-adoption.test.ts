// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { themeInitScript } from "../src/lib/theme-preference";

// Guards the move to frontend v3 (quick-capture#2): the pin, the no-flash
// theme script, and the colours that must follow the theme instead of a literal.

const read = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");

/** The background of the theme the page renders when `data-theme` is unset. */
const oceanLightBackground = () => {
  const block = read("src/style.css").match(/\[data-theme="ocean"\] \{([^}]*)\}/);
  const background = block?.[1].match(/--background:\s*(#[0-9a-f]{6})\s*;/i);
  if (!background) throw new Error("Ocean light --background not found in src/style.css");
  return background[1].toLowerCase();
};

describe("frontend v3 adoption", () => {
  it("pins the @frontend alias to deanjstone/frontend v3.44.1", () => {
    const { registries } = JSON.parse(read("components.json")) as {
      registries: Record<string, { url: string }>;
    };
    expect(registries["@frontend"].url).toBe(
      "https://raw.githubusercontent.com/deanjstone/frontend/v3.44.1/r/{name}.json",
    );
  });

  it("no longer forces dark: the choice comes from the theme preference", () => {
    expect(read("index.html")).not.toMatch(/<html[^>]*class="dark"/);
  });

  it("applies the stored theme before first paint with the registry script", () => {
    expect(read("index.html")).toContain(`<script>${themeInitScript()}</script>`);
  });

  it("keeps the page drawing under the status bar and home indicator", () => {
    const viewport = read("index.html").match(/<meta name="viewport" content="([^"]*)"/);
    expect(viewport?.[1]).toContain("viewport-fit=cover");
  });

  it("takes the PWA manifest colours from the default theme, not a literal", () => {
    const manifest = JSON.parse(read("public/manifest.json")) as {
      theme_color: string;
      background_color: string;
    };
    expect(manifest.theme_color.toLowerCase()).toBe(oceanLightBackground());
    expect(manifest.background_color.toLowerCase()).toBe(oceanLightBackground());
  });

  it("leaves the OS form-control colour scheme to the theme", () => {
    expect(read("src/style.css")).not.toContain("Quick Capture app layer");
  });

  it("titles the page with page-header, not a hand-rolled h1", () => {
    const app = read("src/App.tsx");
    expect(app).toContain('from "@/components/page-header"');
    expect(app).not.toMatch(/<h1[\s>]/);
  });

  it("sizes the page by the dynamic viewport, not the 100vh that iOS Safari overshoots", () => {
    const body = read("index.html").match(/<body class="([^"]*)"/);
    expect(body?.[1].split(/\s+/)).toContain("min-h-dvh");
    expect(body?.[1].split(/\s+/)).not.toContain("min-h-screen");
  });

  it("clears the notch and home indicator on every edge, in portrait and landscape", () => {
    const main = read("src/App.tsx").match(/<main className="([^"]*)"/)?.[1].split(/\s+/) ?? [];
    expect(main).toContain("pt-[max(1rem,env(safe-area-inset-top))]");
    expect(main).toContain("pb-[max(1rem,env(safe-area-inset-bottom))]");
    expect(main).toContain("pl-[max(1rem,env(safe-area-inset-left))]");
    expect(main).toContain("pr-[max(1rem,env(safe-area-inset-right))]");
    // A bare p-4 would pad every edge with no inset at all.
    expect(main).not.toContain("p-4");
  });
});
