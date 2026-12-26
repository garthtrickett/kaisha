// The customers' support page is on this origin too, but notifications are only for the team's app.
const appWindows = async () =>
  (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((w) => new URL(w.url).pathname === "/");

// Shows push notifications. Deliberately caches nothing, so deploys take effect at once.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const CALL_ACTIONS = [
  { action: "answer", title: "Answer" },
  { action: "decline", title: "Decline" },
];

self.addEventListener("push", (e) => {
  const n = e.data.json();
  e.waitUntil(
    (async () => {
      const windows = await appWindows();
      const sub = await self.registration.pushManager.getSubscription();
      // Someone looking at the app already sees the message. Apple cancels
      // subscriptions that skip notifications, so always show them there.
      const apple = sub && new URL(sub.endpoint).hostname.endsWith(".push.apple.com");
      const isSeen = !apple && windows.some((w) => w.focused);
      if (n.call?.state === "over") {
        // Browsers want to see a notification for every push, so this one is there for a moment.
        if (!isSeen) await self.registration.showNotification(n.title, { body: n.body, tag: n.tag, silent: true, icon: "/icon-192.png", data: { url: n.url } });
        for (const shown of await self.registration.getNotifications({ tag: n.tag })) shown.close();
        return;
      }
      if (isSeen) return;
      await self.registration.showNotification(n.title, {
        body: n.body,
        tag: n.tag,
        // The Android app rings for a notification with these buttons and a tag that starts with "call:".
        ...(n.call && { requireInteraction: true, vibrate: [600, 300, 600, 300, 600, 300, 600], actions: CALL_ACTIONS }),
        renotify: true,
        icon: "/icon-192.png",
        data: { url: n.url, callId: n.call?.id },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { url: path, callId } = e.notification.data;
  if (e.action === "decline") return e.waitUntil(fetch(`/api/calls/${callId}/leave`, { method: "POST" }));
  const url = new URL(e.action === "answer" ? `${path}/answer` : path, self.location.origin).href;
  e.waitUntil(
    (async () => {
      const [open] = await appWindows();
      if (!open) return self.clients.openWindow(url);
      await open.focus();
      open.postMessage({ open: new URL(url).hash });
    })(),
  );
});
