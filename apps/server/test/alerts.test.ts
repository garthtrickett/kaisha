import { describe, expect, it, vi } from "vitest";
import { alarmText, shouldRing } from "../src/alerts";
import { setup } from "./helpers";

describe("alert rules", () => {
  it("rings once for what's unread, until it's read or five minutes pass", () => {
    const minute = 60_000;
    expect(shouldRing("m2", null, null, 0)).toBe(true);
    expect(shouldRing("m2", "m1", null, 0)).toBe(true);
    expect(shouldRing("m2", "m2", null, 0)).toBe(false);
    expect(shouldRing("m3", "m1", { id: "m2", at: 0 }, 4 * minute)).toBe(false);
    expect(shouldRing("m3", "m1", { id: "m2", at: 0 }, 5 * minute)).toBe(true);
    expect(shouldRing("m3", "m2", { id: "m2", at: 0 }, 1 * minute)).toBe(true); // read since it rang
  });

  it("says it in one short line", () => {
    expect(alarmText({ title: "bob in #general", body: "The site\n\tis down\u0007!" })).toBe("bob in #general: The site is down !");
    const long = alarmText({ title: "bob", body: "日本語".repeat(100) });
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(240);
    expect(long).toMatch(/^bob: 日本.*…$/);
  });
});

describe("alerts", () => {
  /** alice's phone can be rung. */
  async function world() {
    const rang: string[] = [];
    const t = setup({ alarm: { email: "Alice@home.test", ring: (text) => void rang.push(text), waitMs: 30 } });
    const alice = await t.login("alice");
    const bob = await t.login("bob");
    t.db.prepare("UPDATE users SET email = 'alice@home.test' WHERE name = 'alice'").run();
    const snapshot = async (who: string) => (await t.call(who, "/api/snapshot")).json();
    const set = (who: string, channelId: string, on: boolean) => t.call(who, `/api/alerts/${channelId}`, undefined, on ? "PUT" : "DELETE");
    const pause = () => new Promise((r) => setTimeout(r, 80));
    return { ...t, rang, alice, bob, snapshot, set, pause, ch: await t.general(alice) };
  }

  it("rings for a message in a chosen channel, and says it can't open it by notification too", async () => {
    const { alice, bob, ch, send, set, rang, notified, snapshot, recorded } = await world();
    await send(bob, ch, "before");
    const res = await set(alice, ch, true);
    expect(await res.json()).toEqual({ alerts: [ch] });
    const me = (await snapshot(alice)).me.id;
    expect(recorded.at(-1)).toMatchObject({ frame: { event: { type: "alerts.changed", channelIds: [ch] } }, audience: [me] });
    expect((await snapshot(alice)).alerts).toEqual([ch]);
    await send(bob, ch, "The site is down");
    await vi.waitFor(() => expect(rang).toEqual(["bob in #general: The site is down"]));
    expect(notified).toMatchObject([{ to: [me], notification: { body: "The site is down" } }]);
  });

  it("stays quiet for her own messages, what she has read, what was deleted, and once turned off", async () => {
    const { alice, bob, ch, call, send, set, rang, pause } = await world();
    await set(alice, ch, true);
    await send(alice, ch, "mine");
    await send(bob, ch, "seen");
    await call(alice, `/api/channels/${ch}/read`, undefined, "POST");
    const { message } = await (await send(bob, ch, "oops")).json();
    await call(bob, `/api/messages/${message.id}`, undefined, "DELETE");
    await pause();
    await send(bob, ch, "too late");
    await set(alice, ch, false);
    await pause();
    expect(rang).toEqual([]);
  });

  it("rings once for several messages, and again after she has looked", async () => {
    const { alice, bob, ch, call, send, set, rang, pause } = await world();
    await set(alice, ch, true);
    await send(bob, ch, "one");
    await send(bob, ch, "two");
    await pause();
    await send(bob, ch, "three");
    await pause();
    expect(rang).toEqual(["bob in #general: one"]);
    await call(alice, `/api/channels/${ch}/read`, undefined, "POST");
    await send(bob, ch, "four");
    await pause();
    expect(rang).toHaveLength(2);
  });

  it("is only for whoever's phone it is, and their agents", async () => {
    const { alice, bob, ch, call, app, set, snapshot } = await world();
    expect((await snapshot(bob)).alerts).toBeNull();
    expect((await set(bob, ch, true)).status).toBe(403);
    const { channel: dm } = await (await call(alice, "/api/dms", { userId: (await snapshot(bob)).me.id })).json();
    expect((await set(alice, dm.id, true)).status).toBe(200);
    expect((await set(alice, "nope", true)).status).toBe(404);

    const agentOf = async (who: string) => {
      const { key } = await (await call(who, "/api/agents", { name: `agent${who.length}${who.slice(-4)}` })).json();
      return (path: string, method = "GET") => app.request(path, { method, headers: { authorization: `Bearer ${key}` } });
    };
    const hers = await agentOf(alice);
    expect((await hers(`/api/alerts/${ch}`, "PUT")).status).toBe(200);
    expect((await hers(`/api/alerts/${dm.id}`, "PUT")).status).toBe(404); // not the agent's to know about
    expect((await (await hers("/api/snapshot")).json()).alerts).toEqual([ch]);
    expect((await snapshot(alice)).alerts.sort()).toEqual([ch, dm.id].sort());
    expect((await (await agentOf(bob))(`/api/alerts/${ch}`, "PUT")).status).toBe(403);
  });
});
