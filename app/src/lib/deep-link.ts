import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";
import i18n from "@/i18n";
import { parseProjectLink } from "./links.ts";
import { getState, openProject } from "./store.ts";

/**
 * bustlebox:// links clicked outside the app (to-do apps, Notes, mail …): macOS hands
 * them to the desktop app, which queues them (see `take_pending_links` in lib.rs).
 * Drained on every "open-link" signal and whenever the store becomes ready, so a
 * click that started the app is not lost.
 */
export function installDeepLinks(): () => void {
  if (!("__TAURI_INTERNALS__" in window)) return installWebLinks();
  let draining = false;

  const drain = async () => {
    if (draining || !getState().ready) return;
    draining = true;
    try {
      const links = await invoke<string[]>("take_pending_links");
      for (const link of links) {
        const ref = parseProjectLink(link.replace(/\/$/, ""));
        if (!ref || !openProject(ref.projectId, ref.messageId)) toast.error(i18n.t("project.linkNotFound"));
      }
    } catch {
      // Older shell without the command: nothing to drain.
    } finally {
      draining = false;
    }
  };

  const unlisten = listen("open-link", () => void drain());
  void drain();
  return () => void unlisten.then((stop) => stop());
}

/**
 * Web app (phone): a tapped push message opens "/#project=<id>", either as a fresh
 * start or, with the app running, through a message from the service worker.
 */
function installWebLinks(): () => void {
  const openHash = (hash: string) => {
    const match = hash.match(/(?:project|topic)=([\w-]+)/);
    if (!match) return;
    if (!openProject(match[1]!)) toast.error(i18n.t("project.linkNotFound"));
    history.replaceState(null, "", location.pathname + location.search);
  };
  openHash(location.hash);
  const onMessage = (event: MessageEvent) => {
    if (event.data?.type === "open" && typeof event.data.url === "string") openHash(new URL(event.data.url).hash);
  };
  navigator.serviceWorker?.addEventListener("message", onMessage);
  return () => navigator.serviceWorker?.removeEventListener("message", onMessage);
}
