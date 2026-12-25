// The customers' support page is on this origin too, but notifications are only for the team's app.
const appWindows = async () =>
  (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((w) => new URL(w.url).pathname === "/");

// Shows push notifications. Deliberately caches nothing, so deploys take effect at once.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  const n = e.data.json();
  e.waitUntil(
    (async () => {
      const windows = await appWindows();
      const sub = await self.registration.pushManager.getSubscription();
      // Someone looking at the app already sees the message. Apple cancels
      // subscriptions that skip notifications, so always show them there.
      const apple = sub && new URL(sub.endpoint).hostname.endsWith(".push.apple.com");
      if (!apple && windows.some((w) => w.focused)) return;
      await self.registration.showNotification(n.title, {
        body: n.body,
        tag: n.tag,
        // Someone is calling.
        ...(n.isUrgent && { requireInteraction: true, vibrate: [600, 300, 600, 300, 600, 300, 600] }),
        renotify: true,
        icon: "/icon-192.png",
        data: { url: n.url },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data.url, self.location.origin).href;
  e.waitUntil(
    (async () => {
      const [open] = await appWindows();
      if (!open) return self.clients.openWindow(url);
      await open.focus();
      open.postMessage({ open: new URL(url).hash });
    })(),
  );
});
