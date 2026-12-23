/** Browser side of push notifications. */
import type { KaishaClient } from "@kaisha/client";
import { PushSubscriptionRequest } from "@kaisha/protocol";

export type PushState = "unsupported" | "blocked" | "off" | "on";

const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export function registerServiceWorker(): void {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
}

const subscription = async () => (await navigator.serviceWorker.ready).pushManager.getSubscription();

export async function pushState(): Promise<PushState> {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return (await subscription()) ? "on" : "off";
}

/** Must be called from a click: browsers only show the permission prompt then. */
export async function turnOnPush(client: KaishaClient): Promise<PushState> {
  if ((await Notification.requestPermission()) !== "granted") return pushState();
  const registration = await navigator.serviceWorker.ready;
  const sub = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: await client.pushKey(),
  });
  await client.subscribePush(PushSubscriptionRequest.parse(sub.toJSON()));
  return "on";
}

export async function turnOffPush(client: KaishaClient): Promise<PushState> {
  if (!supported() || !(await navigator.serviceWorker.getRegistration())) return "off";
  const sub = await subscription();
  if (sub) {
    await client.unsubscribePush(sub.endpoint);
    await sub.unsubscribe();
  }
  return pushState();
}
