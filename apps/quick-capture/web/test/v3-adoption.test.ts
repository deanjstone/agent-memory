// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { App } from "../src/App";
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
  it("pins the @frontend alias to deanjstone/frontend v3.45.2", () => {
    const { registries } = JSON.parse(read("components.json")) as {
      registries: Record<string, { url: string }>;
    };
    expect(registries["@frontend"].url).toBe(
      "https://raw.githubusercontent.com/deanjstone/frontend/v3.45.2/r/{name}.json",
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

  it("uses the shared AppShell instead of a hand-rolled main layout", () => {
    const app = read("src/App.tsx");
    expect(app).toContain('from "@/components/app-shell"');
    expect(app).not.toMatch(/<main[\s>]/);

    const shell = read("src/components/app-shell.tsx");
    expect(shell).toContain('data-slot="app-shell-status-fill"');
    expect(shell).toContain("h-[calc(env(safe-area-inset-top)+max(0.75rem,12px))]");
    expect(shell).toContain("pt-[calc(env(safe-area-inset-top)+max(0.75rem,12px))]");
  });

  it("renders the app inside AppShell with its status fill and floating header", () => {
    const html = renderToStaticMarkup(React.createElement(App));
    expect(html).toContain('data-slot="app-shell"');
    expect(html).toContain('data-slot="app-shell-status-fill"');
    expect(html).toContain('data-slot="app-shell-header"');
    expect(html).toContain('data-slot="app-shell-main"');
    expect(html).toContain('aria-label="Settings"');
    expect(html).not.toContain('data-slot="app-shell-tabbar"');
  });

  it("removes the local Back header action from SettingsView (AppShell owns back navigation)", () => {
    const settings = read("src/components/settings-view.tsx");
    expect(settings).not.toContain("ArrowLeftIcon");
    expect(settings).toContain("hideOnPhone");
  });

  it("sets apple-mobile-web-app-status-bar-style to default and covers the offline fallback page with a status strip", () => {
    const indexHtml = read("index.html");
    expect(indexHtml).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default" />');
    expect(indexHtml).not.toContain("black-translucent");

    const offlineHtml = read("public/offline.html");
    expect(offlineHtml).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default" />');
    expect(offlineHtml).not.toContain("black-translucent");
    expect(offlineHtml).toContain('data-slot="status-strip"');
    expect(offlineHtml).toContain("height: calc(env(safe-area-inset-top) + max(0.75rem, 12px));");
    expect(offlineHtml).toContain("position: fixed;");
    expect(offlineHtml).toContain("box-sizing: border-box;");
    expect(offlineHtml).toContain("min-height: 100dvh;");
  });

  it("keeps sheet close touch targets at 44px and form inputs at 16px across breakpoints", () => {
    const sheet = read("src/components/ui/sheet.tsx");
    expect(sheet).toContain("min-h-11 min-w-11");

    const app = read("src/App.tsx");
    expect(app).toContain("text-base md:text-base");
  });
});
