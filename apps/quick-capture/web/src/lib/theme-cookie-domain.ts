import { getRuntimeLinks } from "@/lib/runtime-links";

/** Apps under the registry's cookie domain share the theme cookie; other origins (tailnet, LAN) keep it host-only. */
export const themeCookieDomain = (
  hostname: string,
  cookieDomain: string = getRuntimeLinks().COOKIE_DOMAIN,
): string | undefined =>
  hostname === cookieDomain.slice(1) || hostname.endsWith(cookieDomain) ? cookieDomain : undefined;
