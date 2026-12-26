import "dotenv/config";

import { existsSync } from "node:fs";
import path from "node:path";
import { chromium, devices } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";

chromium.use(StealthPlugin());

const authDir = process.env.AUTH_DIR || "playwright/.auth";
export const authFile = path.join(authDir, "twitter.json");

/**
 * Raised when there is no usable session. Never try to recover from this by
 * signing in programmatically — see the note on the missing `login()` below.
 */
export class SessionError extends Error {
  constructor(message: string) {
    super(`${message}\n\nFix: node dist/cli.js import-cookies --help`);
    this.name = "SessionError";
  }
}

/**
 * There is deliberately no automated login here, and upstream's was removed.
 *
 * X replaced its login flow with a new onboarding API
 * (`/i/jfapi/onboarding/web/actions/*`). Driving the new form from Playwright
 * does reach that API — `begin_login` returns 200 — but X then declines to issue
 * the next onboarding step to an automated client, so the flow never gets as far
 * as the password field. Every retry is another scripted sign-in attempt against
 * a young account, which is precisely the anti-bot exposure argus#230 was
 * written to avoid.
 *
 * Sessions are therefore imported from a real browser rather than earned, which
 * is also what #230 originally specified: "a cookie/session-auth MCP server".
 */

function getProxyConfig() {
  const proxyUrl = process.env.PROXY_URL;
  if (!proxyUrl) {
    return undefined;
  }

  const proxyConfig = {
    server: proxyUrl,
    username: process.env.PROXY_USERNAME,
    password: process.env.PROXY_PASSWORD,
  };

  if (proxyUrl.includes("@")) {
    const match = proxyUrl.match(/^(https?:\/\/)(?:([^:]+):([^@]+)@)?(.+)$/);
    if (match) {
      proxyConfig.server = match[1] + match[4];
      proxyConfig.username = proxyConfig.username || match[2];
      proxyConfig.password = proxyConfig.password || match[3];
    }
  }

  console.error("Using proxy server:", proxyConfig.server);
  return {
    server: proxyConfig.server,
    ...(proxyConfig.username && { username: proxyConfig.username }),
    ...(proxyConfig.password && { password: proxyConfig.password }),
  };
}

async function createBrowser() {
  const proxyConfig = getProxyConfig();

  return chromium.launch({
    timeout: 60000,
    headless: process.env.NODE_ENV !== "development",
    slowMo: 1000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-accelerated-2d-canvas",
    ],
    ...(proxyConfig && { proxy: proxyConfig }),
  });
}

/** URLs X bounces a signed-out client to, old flow and new onboarding alike. */
export function isSignedOutUrl(url: string): boolean {
  return (
    url.includes("/i/flow/login") ||
    url.includes("/i/jf/onboarding") ||
    url.includes("twitter.com/login") ||
    url.includes("/login")
  );
}

export async function getAuthenticatedPage() {
  if (!existsSync(authFile)) {
    throw new SessionError(`No session found at ${authFile}.`);
  }

  const browser = await createBrowser();
  const context = await browser.newContext({
    ...devices["Desktop Chrome"],
    storageState: authFile,
    locale: "en-US",
  });

  await context.addInitScript(
    "Object.defineProperty(navigator, 'webdriver', {get: () => undefined})"
  );

  const page = await context.newPage();
  await page.goto("https://x.com/home");

  if (isSignedOutUrl(page.url())) {
    await context.close();
    await browser.close();
    throw new SessionError(
      `The imported session has expired — https://x.com/home redirected to ${page.url()}.`
    );
  }

  return {
    page,
    close: async () => {
      await page.close();
      await context.close();
      await browser.close();
    },
  };
}
