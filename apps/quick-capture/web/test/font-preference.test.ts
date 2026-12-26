// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SettingsView } from "../src/components/settings-view";
import {
  DEFAULT_FONT,
  FONT_COOKIE_NAME,
  FONTS,
  applyFont,
  fontInitScript,
  parseFont,
  readFont,
  setFont,
  writeFont,
  type Font,
} from "../src/lib/font-preference";

const read = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");

function makeRoot() {
  const attrs = new Map<string, string>();
  return {
    attrs,
    setAttribute: (name: string, value: string) => {
      attrs.set(name, value);
    },
    removeAttribute: (name: string) => {
      attrs.delete(name);
    },
  };
}

function makeStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe("font-preference", () => {
  it("defaults to IBM Plex Sans (default) for missing or invalid values", () => {
    expect(DEFAULT_FONT).toBe("default");
    expect(FONTS).toEqual(["default", "aspekta"]);
    expect(parseFont(null)).toBe("default");
    expect(parseFont(undefined)).toBe("default");
    expect(parseFont("")).toBe("default");
    expect(parseFont("comic-sans")).toBe("default");
    expect(parseFont("aspekta")).toBe("aspekta");
  });

  it("persists the chosen font across reloads via cookie and localStorage", () => {
    const cookies = { cookie: "" };
    const storage = makeStorage();

    expect(readFont({ cookies, storage })).toBe("default");

    writeFont("aspekta", { cookies, storage, secure: false });
    expect(cookies.cookie).toContain(`${FONT_COOKIE_NAME}=aspekta`);
    expect(storage.data.get(FONT_COOKIE_NAME)).toBe("aspekta");

    // Cookie read (primary)
    expect(readFont({ cookies: { cookie: `${FONT_COOKIE_NAME}=aspekta` }, storage: makeStorage() })).toBe(
      "aspekta",
    );
    // localStorage fallback when cookie is absent
    expect(readFont({ cookies: { cookie: "" }, storage })).toBe("aspekta");
  });

  it("sets data-font only for aspekta and removes it for the default", () => {
    const root = makeRoot();
    const cookies = { cookie: "" };
    const storage = makeStorage();

    setFont("aspekta", { root, cookies, storage, secure: false });
    expect(root.attrs.get("data-font")).toBe("aspekta");

    applyFont("default", { root });
    expect(root.attrs.has("data-font")).toBe(false);
  });

  it("embeds the exact fontInitScript in index.html for no-flash reload", () => {
    expect(read("index.html")).toContain(`<script>${fontInitScript()}</script>`);
  });
});

describe("font-aspekta assets and stylesheet", () => {
  const expectedFiles = [
    "public/fonts/ds/AspektaVF.woff2",
    "public/fonts/ds/AzeretMono-Regular.woff2",
    "public/fonts/ds/AzeretMono-Medium.woff2",
    "public/fonts/ds/AzeretMono-SemiBold.woff2",
    "public/fonts/ds/AzeretMono-Bold.woff2",
    "public/fonts/ds/LICENSE-Aspekta.txt",
    "public/fonts/ds/OFL-Azeret-Mono.txt",
    "public/fonts/ds/AUTHORS-Azeret-Mono.txt",
  ];

  it("ships all Aspekta and Azeret Mono font files and licences", () => {
    for (const file of expectedFiles) {
      expect(existsSync(path.join(__dirname, "..", file)), file).toBe(true);
    }
  });

  it("imports ds-fonts.css from style.css and scopes overrides to data-font=aspekta", () => {
    expect(read("src/style.css")).toContain('@import "./ds-fonts.css";');
    const css = read("src/ds-fonts.css");
    expect(css).toContain('font-family: "Aspekta Variable"');
    expect(css).toContain('font-family: "Azeret Mono"');
    expect(css).toContain('[data-font="aspekta"][data-font="aspekta"]');
  });
});

describe("SettingsView font option", () => {
  const renderSettings = (font: Font) =>
    renderToStaticMarkup(
      React.createElement(SettingsView, {
        font,
        onFontChange: () => undefined,
        onBack: () => undefined,
      }),
    );

  it("renders both IBM Plex Sans and Aspekta + Azeret Mono with IBM Plex Sans selected by default", () => {
    const html = renderSettings("default");
    expect(html).toContain("Settings");
    expect(html).toContain("Font");
    expect(html).toContain("IBM Plex Sans");
    expect(html).toContain("Aspekta + Azeret Mono");
    expect(html).toContain('data-font="aspekta"');
    expect(html).toMatch(/aria-checked="true"[^>]*>.*IBM Plex Sans/);
    expect(html).toMatch(/aria-checked="false"[^>]*>.*Aspekta \+ Azeret Mono/);
  });

  it("marks Aspekta + Azeret Mono selected when chosen", () => {
    const html = renderSettings("aspekta");
    expect(html).toMatch(/aria-checked="false"[^>]*>.*IBM Plex Sans/);
    expect(html).toMatch(/aria-checked="true"[^>]*>.*Aspekta \+ Azeret Mono/);
  });
});
