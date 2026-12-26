import type { Call, JoinCallResponse, Message, Snapshot } from "@kaisha/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECK_MS, CONNECT_MS, MISSED, RING_MS, STARTED, summary } from "../src/calls";
import type { Voice } from "../src/voice";
import { setup } from "./helpers";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => void vi.useRealTimers());

/** LiveKit, as far as we ask it things. Tests move people in and out of `rooms`. */
function fakeVoice() {
  const rooms = new Map<string, Set<string>>();
  const state = { isDown: false };
  const up = () => {
    if (state.isDown) throw new Error("connection refused");
  };
  const voice: Voice = {
    url: "wss://voice.test",
    admit: async (id, userId) => (up(), rooms.set(id, rooms.get(id) ?? new Set()), `${userId}@${id}`),
    present: async (id) => (up(), [...(rooms.get(id) ?? [])]),
    remove: async (id, userId) => (up(), void rooms.get(id)?.delete(userId)),
    end: async (id) => void rooms.delete(id),
  };
  return { voice, rooms, state };
}

async function team() {
  const { voice, rooms, state } = fakeVoice();
  const t = setup({ voice });
  const [a, b, c] = [await t.login("alice"), await t.login("bob"), await t.login("carol")];
  const snapshot = async (who: string): Promise<Snapshot> => (await t.call(who, "/api/snapshot")).json();
  const { users } = await snapshot(a);
  const idOf = (name: string) => users.find((u) => u.name === name)!.id;
  const dm = (await (await t.call(a, "/api/dms", { userId: idOf("bob") })).json()).channel.id as string;
  const general = await t.general(a);
  const pass = (ms = CHECK_MS) => vi.advanceTimersByTimeAsync(ms);
  /** Joins, connects, and waits until we've noticed. */
  const join = async (who: string, name: string, channelId: string): Promise<JoinCallResponse> => {
    const joined = (await (await t.call(who, `/api/channels/${channelId}/call`, {})).json()) as JoinCallResponse;
    rooms.get(joined.call.id)!.add(idOf(name));
    await pass();
    return joined;
  };
  const drop = async (callId: string, name: string) => (rooms.get(callId)!.delete(idOf(name)), pass());
  const leave = (who: string, callId: string) => t.call(who, `/api/calls/${callId}/leave`, {});
  const calls = async (who: string): Promise<Call[]> => (await snapshot(who)).calls!;
  const said = async (who: string, channelId: string): Promise<string[]> =>
    (await (await t.call(who, `/api/channels/${channelId}/messages`)).json()).messages.map((m: Message) => m.body);
  return { ...t, a, b, c, idOf, dm, general, rooms, state, pass, join, drop, leave, calls, said, snapshot };
}

describe("calls", () => {
  it("let everyone in a channel join and leave, and end with the last one", async () => {
    const { a, b, c, idOf, general, join, leave, calls, said, rooms, notified } = await team();
    const { call, url, token } = await join(a, "alice", general);
    expect({ url, token }).toEqual({ url: "wss://voice.test", token: `${idOf("alice")}@${call.id}` });
    expect((await join(b, "bob", general)).call.id).toBe(call.id);
    expect(await calls(c)).toMatchObject([{ id: call.id, channelId: general, present: [idOf("alice"), idOf("bob")].sort(), endedAt: null }]);
    expect(await said(c, general)).toEqual([STARTED]);
    expect(notified).toEqual([]); // a channel doesn't ring

    await leave(a, call.id);
    expect(rooms.get(call.id)).toEqual(new Set([idOf("bob")]));
    expect(await calls(c)).toMatchObject([{ present: [idOf("bob")] }]);
    await leave(b, call.id);
    expect(await calls(c)).toEqual([]);
    expect(await said(c, general)).toEqual(["📞 Call, under a minute"]);
    expect((await leave(b, call.id)).status).toBe(200); // retried
  });

  it("ring the other person, and are over for both when one hangs up", async () => {
    const { a, b, idOf, dm, join, leave, calls, said, rooms, notified, pass, frames } = await team();
    const { call } = await join(a, "alice", dm);
    expect(notified).toEqual([{ to: [idOf("bob")], notification: { title: "alice", body: STARTED, url: `/#/c/${dm}`, tag: `call:${dm}`, call: { id: call.id, state: "ringing" } } }]);
    await join(b, "bob", dm);
    await pass(RING_MS + 65_000);
    expect(await calls(a)).toHaveLength(1);
    await leave(b, call.id);
    expect(await calls(a)).toEqual([]);
    // Clients skip an event with a lower seq than the last one they got.
    const seqs = frames.flatMap((f) => (f.type === "event" ? [f.seq] : []));
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(frames.at(-1)).toMatchObject({ event: { type: "call.changed", call: { id: call.id, present: [] } } });
    expect(rooms.has(call.id)).toBe(false);
    expect(await said(a, dm)).toEqual(["📞 Call, 2 min"]);
    // Bob's other devices stop ringing once, when he answers.
    expect(notified.slice(1)).toMatchObject([{ to: [idOf("bob")], notification: { tag: `call:${dm}`, call: { id: call.id, state: "over" } } }]);
  });

  it("are missed when nobody answers, when they're declined and when the caller gives up", async () => {
    const { a, b, idOf, dm, join, leave, calls, said, notified, snapshot, pass } = await team();
    await join(a, "alice", dm);
    await pass(RING_MS);
    expect(await calls(b)).toEqual([]);
    const heard = () => notified.splice(0).filter((n) => n.to.length).map((n) => [n.to, n.notification.body, n.notification.call?.state]);
    const missed = [
      [[idOf("bob")], STARTED, "ringing"],
      [[idOf("bob")], MISSED, "over"],
      [[idOf("bob")], MISSED, undefined], // this one stays
    ];
    expect(heard()).toEqual(missed);
    const { inbox } = await snapshot(b);
    expect(inbox.items).toMatchObject([{ state: "unread", cause: { reason: "dm" } }]);
    expect(inbox.messages.map((m) => m.body)).toEqual([MISSED]);

    await leave(b, (await join(a, "alice", dm)).call.id);
    expect(heard()).toEqual(missed.slice(0, 2)); // Bob knows he declined
    await leave(a, (await join(a, "alice", dm)).call.id);
    expect(heard()).toEqual(missed);
    expect(await calls(a)).toEqual([]);
    expect(await said(b, dm)).toEqual([MISSED, MISSED, MISSED]);
  });

  it("wait a moment for someone whose connection dropped", async () => {
    const { a, b, idOf, dm, join, drop, calls, rooms, pass } = await team();
    const { call } = await join(a, "alice", dm);
    await join(b, "bob", dm);
    await drop(call.id, "bob");
    expect(await calls(a)).toMatchObject([{ present: [idOf("alice")] }]);
    rooms.get(call.id)!.add(idOf("bob"));
    await pass(CONNECT_MS * 2);
    expect(await calls(a)).toMatchObject([{ present: [idOf("alice"), idOf("bob")].sort() }]);
    await drop(call.id, "bob");
    await pass(CONNECT_MS + CHECK_MS);
    expect(await calls(a)).toEqual([]);
  });

  it("end when whoever started never connects, or LiveKit is gone", async () => {
    const { a, general, call, calls, join, pass, state } = await team();
    await call(a, `/api/channels/${general}/call`, {});
    expect(await calls(a)).toHaveLength(1);
    await pass(CONNECT_MS + CHECK_MS);
    expect(await calls(a)).toEqual([]);

    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await join(a, "alice", general);
    state.isDown = true;
    await pass(CONNECT_MS + 2 * CHECK_MS);
    expect(await calls(a)).toEqual([]);
    const refused = await call(a, `/api/channels/${general}/call`, {});
    expect(refused.status).toBe(502);
    expect(await calls(a)).toEqual([]);
    quiet.mockRestore();
  });

  it("between two people are nobody else's business", async () => {
    const { a, c, idOf, dm, join, leave, call, calls, recorded } = await team();
    const { call: going } = await join(a, "alice", dm);
    expect((await call(c, `/api/channels/${dm}/call`, {})).status).toBe(404);
    expect((await leave(c, going.id)).status).toBe(404);
    expect(await calls(c)).toEqual([]);
    const events = recorded.filter((r) => r.frame.type === "event" && r.frame.event.type === "call.changed");
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect([...e.audience!].sort()).toEqual([idOf("alice"), idOf("bob")].sort());
  });

  it("don't let someone listen on after they were removed", async () => {
    const { a, app, general, call, join, rooms, pass, calls, idOf } = await team();
    const { agent, key } = await (await call(a, "/api/agents", { name: "helper" })).json();
    const { call: going } = await join(a, "alice", general);
    const asked = await app.request(`/api/channels/${general}/call`, { method: "POST", headers: { authorization: `Bearer ${key}` } });
    expect(asked.status).toBe(200);
    rooms.get(going.id)!.add(agent.user.id);
    await pass();
    expect((await calls(a))[0]!.present).toContain(agent.user.id);
    await call(a, `/api/agents/${agent.user.id}`, undefined, "DELETE");
    await pass();
    expect(rooms.get(going.id)).toEqual(new Set([idOf("alice")]));
  });

  it("aren't there for issues, or where they aren't set up", async () => {
    const { a, call } = await team();
    const { issue } = await (await call(a, "/api/issues", { title: "T" })).json();
    expect((await call(a, `/api/channels/${issue.channelId}/call`, {})).status).toBe(400);
    const without = setup();
    const x = await without.login("alice");
    expect((await (await without.call(x, "/api/snapshot")).json()).calls).toBeNull();
    expect((await without.call(x, `/api/channels/${await without.general(x)}/call`, {})).status).toBe(501);
  });

  it("say how long they were", () => {
    const after = (min: number) => summary({ joined: ["a", "b"], startedAt: 0 } as unknown as Call, true, min * 60_000);
    expect([0.2, 1, 60, 125].map(after)).toEqual(["📞 Call, under a minute", "📞 Call, 1 min", "📞 Call, 1 h", "📞 Call, 2 h 5 min"]);
  });
});
