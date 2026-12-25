// Bustlebox service worker: lets the app be installed on the home screen and
// shows push messages from the hub. Data always comes live from the hub.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Bustlebox", body: event.data ? event.data.text() : "" };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "Bustlebox", {
      body: data.body || "",
      tag: data.tag,
      // `icon` is the large picture on the right: the agent who wrote. Android
      // already shows the app icon on the left, and without an icon it would draw
      // a circle with the first letter of the address. Only the test message has
      // no agent and falls back to the app icon.
      // The badge is the status-bar symbol; Android uses only its alpha channel,
      // so it must be white on transparent or it turns into a plain square.
      icon: data.icon || "/icon-192.png",
      badge: "/badge-96.png",
      data: { url: data.url || "/" },
    }),
  );
});

// A tap opens the project: in the running app if there is one, else a new window.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      const client = clients[0];
      if (client) {
        await client.focus();
        client.postMessage({ type: "open", url });
        return;
      }
      await self.clients.openWindow(url);
    }),
  );
});
