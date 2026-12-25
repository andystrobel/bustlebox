import { isIos, isStandalone, isWebApp } from "@/lib/api";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import i18n from "./i18n";
import { App } from "./App";
import { initTheme } from "./lib/theme";
import "./index.css";

document.documentElement.lang = i18n.language;
initTheme();

// Served by the hub (phone, browser): register the service worker (home screen, later push).
if (isWebApp()) {
  document.documentElement.classList.add("web-app");
  // On-screen keyboard up (the visual viewport shrinks): the composer drops its home-bar gap.
  const vv = window.visualViewport;
  const update = () => document.documentElement.classList.toggle("keyboard-open", !!vv && window.innerHeight - vv.height > 120);
  vv?.addEventListener("resize", update);
  update();
}
// iPhone: a home-screen app has its own storage, so pairing in Safari would be lost. With a
// pairing code in the address, drop the manifest: iOS then keeps this exact address (with the
// code) as the app's start page, and the app pairs itself on first start.
if (isWebApp() && isIos() && !isStandalone() && new URLSearchParams(window.location.search).has("pair")) {
  document.querySelector('link[rel="manifest"]')?.remove();
}
if (isWebApp() && "serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js").catch(() => undefined);

// Files dropped next to the composer must not replace the app with the file (browser default).
const isFileDrag = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
window.addEventListener("dragover", (e) => {
  // A drop zone (composer) already accepted it; everywhere else show "not allowed".
  if (!isFileDrag(e) || e.defaultPrevented) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = "none";
});
window.addEventListener("drop", (e) => isFileDrag(e) && e.preventDefault());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
