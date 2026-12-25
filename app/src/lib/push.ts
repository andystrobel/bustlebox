import { api, isIos, isStandalone, type PushPrefs } from "./api.ts";

/**
 * Web push on the phone (phase 3). iOS only offers it to the app on the home
 * screen (iOS 16.4+), never to Safari tabs.
 */
export type PushSupport = "ok" | "needs-home-screen" | "unsupported";

export function pushSupport(): PushSupport {
  const apis = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  if (isIos() && !isStandalone()) return "needs-home-screen";
  return apis ? "ok" : "unsupported";
}

async function registration(): Promise<ServiceWorkerRegistration> {
  return (await navigator.serviceWorker.getRegistration("/")) ?? (await navigator.serviceWorker.register("/sw.js"));
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== "ok") return null;
  return (await registration()).pushManager.getSubscription();
}

/** The prefs stored on the hub for this phone, or null when push is off. */
export async function pushStatus(): Promise<PushPrefs | null> {
  const sub = await currentSubscription();
  if (!sub || Notification.permission !== "granted") return null;
  const { prefs } = await api.pushStatus(sub.endpoint);
  // Subscribed in the browser but unknown to the hub (e.g. after removing the device): register again.
  return prefs ?? (await api.pushSubscribe(sub.toJSON())).prefs;
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

/** Must run from a tap (iOS asks for permission only then). */
export async function enablePush(): Promise<PushPrefs> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error(permission === "denied" ? "denied" : "dismissed");
  const reg = await registration();
  const { publicKey } = await api.pushKey();
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
  return (await api.pushSubscribe(sub.toJSON())).prefs;
}

export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await api.pushUnsubscribe(sub.endpoint).catch(() => undefined);
  await sub.unsubscribe();
}

export async function savePushPrefs(prefs: PushPrefs): Promise<void> {
  const sub = await currentSubscription();
  if (sub) await api.pushSubscribe(sub.toJSON(), prefs);
}

export async function testPush(): Promise<boolean> {
  const sub = await currentSubscription();
  return sub ? (await api.pushTest(sub.endpoint)).delivered : false;
}
