import { describe, expect, it } from "vitest";
import { vapidKeys } from "../src/push";
import { setup } from "./helpers";

const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: "p", auth: "a" } });

describe("push subscriptions", () => {
  it("keeps one server identity", () => {
    const { db } = setup();
    expect(vapidKeys(db)).toEqual(vapidKeys(db));
  });

  it("moves a shared browser to whoever signed in last", async () => {
    const { db, login, call } = setup();
    const [a, b] = [await login("alice"), await login("bob")];
    await call(a, "/api/push/subscribe", sub("https://push.test/1"));
    await call(b, "/api/push/subscribe", sub("https://push.test/1"));
    const rows = db.prepare("SELECT u.name FROM push_subscriptions p JOIN users u ON u.id = p.user_id").all();
    expect(rows.map((r) => r.name)).toEqual(["bob"]);
    await call(a, "/api/push/unsubscribe", { endpoint: "https://push.test/1" }); // not alice's any more
    expect(db.prepare("SELECT 1 FROM push_subscriptions").all()).toHaveLength(1);
  });

  it("only accepts https endpoints", async () => {
    const { login, call } = setup();
    const a = await login();
    expect((await call(a, "/api/push/subscribe", sub("http://169.254.169.254/x"))).status).toBe(400);
  });
});
