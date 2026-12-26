import { REGISTRY as PLACEHOLDER_REGISTRY } from "@/lib/links";
import { createLinks, type LinkRegistry } from "@/lib/links-core";

declare global {
  interface Window {
    __QUICK_CAPTURE_LINKS__?: LinkRegistry;
  }
}

export function getRuntimeLinks(override?: LinkRegistry) {
  const registry: LinkRegistry =
    override ??
    (typeof window !== "undefined" && window.__QUICK_CAPTURE_LINKS__
      ? window.__QUICK_CAPTURE_LINKS__
      : PLACEHOLDER_REGISTRY);
  return {
    registry,
    ...createLinks(registry),
  };
}
