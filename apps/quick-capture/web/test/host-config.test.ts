// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { App, buildSwitcherApps } from "../src/App";
import type { LinkRegistry } from "../src/lib/links-core";
import { getRuntimeLinks } from "../src/lib/runtime-links";
import { themeCookieDomain } from "../src/lib/theme-cookie-domain";

const INVENTED_CLIENT_LINKS: LinkRegistry = {
  revision: 6,
  domain: "acme.test",
  cookieDomain: ".acme.test",
  tailnetHost: "",
  entries: [
    {
      id: "notes",
      name: "Notes",
      description: "Invented notes app",
      bucket: "internal",
      status: "live",
      host: "notes.acme.test",
      path: "/",
      switcher: true,
      routes: [],
    },
    {
      id: "tasks",
      name: "Tasks",
      description: "Invented tasks app",
      bucket: "internal",
      status: "live",
      host: "tasks.acme.test",
      path: "/app",
      switcher: true,
      routes: [],
    },
  ],
};

const globalWithWindow = globalThis as {
  window?: { location?: { hostname: string }; __QUICK_CAPTURE_LINKS__?: LinkRegistry };
};

afterEach(() => {
  delete globalWithWindow.window;
});

describe("web runtime host config", () => {
  it("uses placeholder links and cookie domain when no host config is injected", () => {
    expect(getRuntimeLinks().COOKIE_DOMAIN).toBe(".example.com");
    expect(themeCookieDomain("capture.example.com")).toBe(".example.com");
    expect(buildSwitcherApps().map((app) => app.id)).toEqual(["capture"]);
  });

  it("uses host cookieDomain and switcher apps when window.__QUICK_CAPTURE_LINKS__ is present", () => {
    globalWithWindow.window = {
      location: { hostname: "capture.acme.test" },
      __QUICK_CAPTURE_LINKS__: INVENTED_CLIENT_LINKS,
    };

    expect(getRuntimeLinks().COOKIE_DOMAIN).toBe(".acme.test");
    expect(themeCookieDomain("capture.acme.test")).toBe(".acme.test");
    expect(themeCookieDomain("acme.test")).toBe(".acme.test");
    expect(themeCookieDomain("capture.example.com")).toBeUndefined();

    expect(buildSwitcherApps()).toEqual([
      {
        id: "capture",
        name: "Quick Capture",
        href: "/",
        description: "Phone-first capture into the vault inbox",
      },
      {
        id: "notes",
        name: "Notes",
        href: "https://notes.acme.test/",
        description: "Invented notes app",
      },
      {
        id: "tasks",
        name: "Tasks",
        href: "https://tasks.acme.test/app/",
        description: "Invented tasks app",
      },
    ]);

    const html = renderToStaticMarkup(React.createElement(App));
    expect(html).toContain('data-slot="app-shell"');
  });

  it("ships valid default PNG icons in web/public/icons for placeholder builds", () => {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const file of ["apple-touch-icon.png", "icon-192.png", "icon-512.png"]) {
      const bytes = readFileSync(path.join(__dirname, "..", "public", "icons", file));
      expect(bytes.subarray(0, 8).equals(pngMagic)).toBe(true);
    }
  });
});
