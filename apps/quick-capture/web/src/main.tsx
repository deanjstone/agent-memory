import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./style.css";
import { App } from "@/App";

/**
 * Keep the browser/PWA chrome colour in step with the design token rather
 * than duplicating a literal hex in index.html. The theme script and the
 * theme preference hook change `data-theme` and the `dark` class, so re-sync
 * when either moves.
 */
function syncThemeColor() {
  const background = getComputedStyle(document.documentElement)
    .getPropertyValue("--background")
    .trim();
  if (!background) return;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background);
}

syncThemeColor();
new MutationObserver(syncThemeColor).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["class", "data-theme"],
});

createRoot(document.getElementById("app")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error: unknown) => {
      console.error("Service worker registration failed", error);
    });
  });
}
