import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import express, { Router } from "express";
import { injectClientLinks } from "./host-config.js";
import type { LinkRegistry } from "./lib/links-core.js";

export interface WebAssetsOptions {
  readonly webDistDir: string;
  readonly iconsDir?: string;
  readonly clientLinks?: LinkRegistry;
}

export function createWebAssetsRouter(options: WebAssetsOptions): Router {
  const { webDistDir, iconsDir, clientLinks } = options;
  const router = Router();

  if (iconsDir) {
    router.use("/icons", express.static(iconsDir));
  }

  if (clientLinks) {
    const indexPath = join(webDistDir, "index.html");
    const serveInjectedIndex = (_req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (!existsSync(indexPath)) {
        next();
        return;
      }
      const rawHtml = readFileSync(indexPath, "utf8");
      const html = injectClientLinks(rawHtml, clientLinks);
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(html);
    };
    router.get("/", serveInjectedIndex);
    router.get("/index.html", serveInjectedIndex);
  }

  router.use(express.static(webDistDir, { index: clientLinks ? false : "index.html" }));

  return router;
}
