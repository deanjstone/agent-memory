import { COOKIE_DOMAIN } from "@/lib/links";

/** Apps under the registry's cookie domain share the theme cookie; other origins (tailnet, LAN) keep it host-only. */
export const themeCookieDomain = (hostname: string): string | undefined =>
  hostname === COOKIE_DOMAIN.slice(1) || hostname.endsWith(COOKIE_DOMAIN) ? COOKIE_DOMAIN : undefined;
