import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";
import i18n from "@/i18n";
import { getState } from "./store.ts";

declare const __APP_VERSION__: string;
/** Version of this app (desktop or web app), from tauri.conf.json at build time. */
export const APP_VERSION: string = __APP_VERSION__;

const SEEN_VERSION_KEY = "bustlebox.seenVersion";

/**
 * Updates install in the background and often apply on a restart nobody watched
 * (app quit, unattended restart). Says once that the new version is running, so an
 * update never happens unnoticed.
 */
export function announceUpdatedVersion(): void {
  const seen = localStorage.getItem(SEEN_VERSION_KEY);
  localStorage.setItem(SEEN_VERSION_KEY, APP_VERSION);
  if (seen && seen !== APP_VERSION) {
    toast.success(i18n.t("update.updated", { version: APP_VERSION }), { id: "updated", duration: 8000 });
  }
}

export type UpdateCheck = { kind: "current" } | { kind: "ready"; version: string } | { kind: "busy" } | { kind: "failed"; error: string };

/** "Check for updates" in the settings (desktop app only). Downloads and installs a found update. */
export async function checkForUpdateNow(): Promise<UpdateCheck> {
  try {
    const version = await invoke<string | null>("check_for_update");
    return version ? { kind: "ready", version } : { kind: "current" };
  } catch (error) {
    return String(error) === "busy" ? { kind: "busy" } : { kind: "failed", error: String(error) };
  }
}

/** The installed update waiting for a restart (desktop app only). */
export function pendingUpdate(): Promise<string | null> {
  if (!("__TAURI_INTERNALS__" in window)) return Promise.resolve(null);
  return invoke<string | null>("pending_update").catch(() => null);
}

/**
 * A new version is installed on disk (see updates.rs) and needs a restart. The
 * restart never cuts off working agents: on request it waits until all are idle;
 * an unattended machine (window in the background for a while) restarts by itself
 * once nobody works.
 */
export function installUpdateNotice(): () => void {
  if (!("__TAURI_INTERNALS__" in window)) return () => undefined;
  let version: string | null = null;
  let wanted = false;
  let blurredAt: number | null = document.hasFocus() ? null : Date.now();
  const UNATTENDED_MS = 10 * 60_000;

  const busy = () => getState().projects.some((t) => t.activity && t.activity !== "idle");
  const restart = () => void invoke("restart_for_update").catch(() => undefined);

  const show = (v: string) => {
    if (version) return;
    version = v;
    toast(i18n.t("update.ready", { version: v }), {
      id: "update",
      duration: Infinity,
      action: {
        label: i18n.t("update.restart"),
        onClick: () => {
          if (!busy()) return restart();
          wanted = true;
          toast(i18n.t("update.waiting"), { id: "update-wait", duration: Infinity });
        },
      },
    });
  };

  const tick = () => {
    if (!version || busy()) return;
    const unattended = blurredAt !== null && Date.now() - blurredAt > UNATTENDED_MS;
    if (wanted || unattended) restart();
  };

  // Back at the window: look for a new version (at most every two minutes).
  let lastCheck = Date.now();
  const onFocus = () => {
    blurredAt = null;
    if (version || Date.now() - lastCheck < 2 * 60_000) return;
    lastCheck = Date.now();
    void invoke("check_for_update").catch(() => undefined);
  };
  const onBlur = () => (blurredAt = Date.now());
  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onBlur);
  const timer = setInterval(tick, 15_000);
  const unlisten = listen<string>("update-ready", (e) => show(e.payload));
  void invoke<string | null>("pending_update")
    .then((v) => v && show(v))
    .catch(() => undefined);

  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", onBlur);
    void unlisten.then((stop) => stop());
  };
}

/**
 * While the app can't load (e.g. the hub already speaks a newer version), the
 * restart notice above never shows. This looks for an installed update anyway,
 * so the error screen can offer the restart instead of leaving the user stuck.
 */
export function watchPendingUpdate(onReady: (version: string) => void): () => void {
  if (!("__TAURI_INTERNALS__" in window)) return () => undefined;
  let stopped = false;
  const poll = async () => {
    const version = await invoke<string | null>("pending_update").catch(() => null);
    if (version && !stopped) onReady(version);
    return Boolean(version);
  };
  void invoke("check_for_update").catch(() => undefined);
  void poll();
  const timer = setInterval(() => void poll().then((found) => found && clearInterval(timer)), 5_000);
  const unlisten = listen<string>("update-ready", (event) => !stopped && onReady(event.payload));
  return () => {
    stopped = true;
    clearInterval(timer);
    void unlisten.then((stop) => stop());
  };
}

export function restartForUpdate(): void {
  void invoke("restart_for_update").catch(() => undefined);
}
