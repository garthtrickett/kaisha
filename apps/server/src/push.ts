/** Push slice: notifications to phones and desktops, even with the app closed. */
import { PushSubscriptionRequest } from "@kaisha/protocol";
import { Hono } from "hono";
import { generateVAPIDKeys, sendNotification } from "web-push";
import type { AuthedEnv } from "./auth";
import type { Db } from "./db";
import { parseBody } from "./http";

/**
 * With a `call` it's about that call: `ringing` offers to answer it, `over` takes that away again.
 * The Android app turns the first into a real incoming call.
 */
export type Notification = Readonly<{ title: string; body: string; url: string; tag: string; call?: Readonly<{ id: string; state: "ringing" | "over" }> }>;
/** The start of a text, as long as phones show. */
export const excerpt = (text: string): string => (text.length > 200 ? `${text.slice(0, 199)}…` : text);

/** Fire and forget: a failed notification never fails the action that caused it. */
export type Notify = (userIds: readonly string[], notification: Notification) => void;

type VapidKeys = { publicKey: string; privateKey: string };

/** The server's push identity, made once. Changing it would silently break every subscription. */
export function vapidKeys(db: Db): VapidKeys {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'vapid'").get() as { value: string } | undefined;
  if (row) return JSON.parse(row.value) as VapidKeys;
  const keys = generateVAPIDKeys();
  db.prepare("INSERT INTO settings (key, value) VALUES ('vapid', ?)").run(JSON.stringify(keys));
  return keys;
}

export function createNotify(db: Db, appUrl: string): Notify {
  const keys = vapidKeys(db);
  // Push services require an https or mailto contact.
  const subject = appUrl.startsWith("https:") ? appUrl : "mailto:kaisha@localhost.invalid";

  return (userIds, notification) => {
    const payload = JSON.stringify(notification);
    // A sleeping phone has to wake up for a call, but not ring for one from an hour ago.
    const delivery = notification.call ? { TTL: 60, urgency: "high" as const } : { TTL: 24 * 60 * 60 };
    for (const userId of userIds) {
      const subs = db.prepare("SELECT endpoint, keys FROM push_subscriptions WHERE user_id = ?").all(userId) as {
        endpoint: string;
        keys: string;
      }[];
      for (const s of subs) {
        sendNotification(
            { endpoint: s.endpoint, keys: JSON.parse(s.keys) as { p256dh: string; auth: string } },
            payload,
            { vapidDetails: { subject, ...keys }, timeout: 10_000, ...delivery },
          )
          .catch((err: { statusCode?: number; message?: string }) => {
            // The browser unsubscribed or was uninstalled.
            if (err.statusCode === 404 || err.statusCode === 410) {
              db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(s.endpoint);
            } else console.error("Push failed:", err.statusCode ?? err.message);
          });
      }
    }
  };
}

export function pushRoutes({ db }: { db: Db }) {
  return new Hono<AuthedEnv>()
    .get("/key", (c) => c.json({ key: vapidKeys(db).publicKey }))
    .post("/subscribe", async (c) => {
      const sub = await parseBody(c, PushSubscriptionRequest);
      // A shared browser belongs to whoever signed in last.
      db.prepare(
        `INSERT INTO push_subscriptions (endpoint, user_id, keys, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, keys = excluded.keys`,
      ).run(sub.endpoint, c.get("user").id, JSON.stringify(sub.keys), Date.now());
      return c.json({ ok: true });
    })
    .post("/unsubscribe", async (c) => {
      const { endpoint } = await parseBody(c, PushSubscriptionRequest.pick({ endpoint: true }));
      db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").run(endpoint, c.get("user").id);
      return c.json({ ok: true });
    });
}
