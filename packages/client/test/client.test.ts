import type { Message, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { KaishaClient } from "../src/client";
import { selectTimeline } from "../src/model";

const me = { id: "me", name: "me", createdAt: 0 };
const snapshot: Snapshot = { me, users: [me], channels: [{ id: "c1", name: "general", members: null, createdAt: 0 }], issues: [], unread: {}, inbox: { items: [], messages: [] }, mailbox: null, seq: 0 };

const msg = (id: string, over: Partial<Message> = {}): Message => ({
  id,
  channelId: "c1",
  authorId: me.id,
  body: id,
  parentId: null,
  clientId: null,
  replyCount: 0,
  version: 1,
  mentions: [],
  reactions: [],
  attachments: [],
  createdAt: 0,
  editedAt: null,
  deletedAt: null,
  ...over,
});

class FakeSocket {
  static last: FakeSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  close() {
    this.onclose?.();
  }
}

type Handler = (body: unknown) => Response | Promise<Response>;

function client(routes: Record<string, Handler>) {
  let ids = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(url).split("?")[0]}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: key }), { status: 404 });
    return handler(init?.body ? JSON.parse(String(init.body)) : undefined);
  }) as typeof fetch;
  return new KaishaClient({
    wsUrl: "ws://test/ws",
    fetch: fetchImpl,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    newClientId: () => `client-${ids++}`,
    now: () => 0,
  });
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const tick = () => new Promise((r) => setTimeout(r, 0));

async function online(c: KaishaClient) {
  await c.start();
  FakeSocket.last!.onopen!();
  await tick();
}

describe("KaishaClient", () => {
  it("is signed out when the snapshot is unauthorized", async () => {
    const c = client({ "GET /api/snapshot": () => json({}, 401) });
    await c.start();
    expect(c.getState().status).toBe("signed-out");
  });

  it("connects from the snapshot's cursor", async () => {
    const c = client({ "GET /api/snapshot": () => json({ ...snapshot, seq: 42 }) });
    await c.start();
    expect(FakeSocket.last!.url).toBe("ws://test/ws?after=42");
  });

  it("loads the opened channel once online", async () => {
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "GET /api/channels/c1/messages": () => json({ messages: [msg("a1")], hasMore: false }),
    });
    await online(c);
    c.openChannel("c1");
    await tick();
    expect(selectTimeline(c.getState(), "c1")).toEqual([msg("a1")]);
  });

  it("shows a send immediately and swaps in the confirmed message", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "GET /api/channels/c1/messages": () => json({ messages: [], hasMore: false }),
      "POST /api/channels/c1/messages": async (body) => {
        await gate;
        const { clientId } = body as { clientId: string };
        return json({ message: msg("m1", { body: "hi", clientId }) }, 201);
      },
    });
    await online(c);
    c.openChannel("c1");
    await tick();

    c.sendMessage("c1", " hi ");
    expect(c.getState().outbox).toMatchObject([{ body: "hi", state: "sending" }]);

    release();
    await tick();
    await tick();
    expect(c.getState().outbox).toEqual([]);
    expect(selectTimeline(c.getState(), "c1").map((m) => m.body)).toEqual(["hi"]);
  });

  it("requeues a send after a network error and resends it with the same clientId", async () => {
    const sent: string[] = [];
    let fail = true;
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "GET /api/me": () => json({ user: me }),
      "POST /api/channels/c1/messages": (body) => {
        const { clientId } = body as { clientId: string };
        sent.push(clientId);
        if (fail) throw new TypeError("Failed to fetch");
        return json({ message: msg("m1", { clientId }) }, 201);
      },
    });
    await online(c);
    c.sendMessage("c1", "hi");
    await tick();
    expect(c.getState().outbox[0]!.state).toBe("queued");
    expect(c.getState().status).toBe("offline");

    fail = false;
    // Simulate the reconnect the backoff timer would perform.
    await (c as unknown as { reconnect(): Promise<void> }).reconnect();
    FakeSocket.last!.onopen!();
    await tick();
    await tick();
    expect(sent).toEqual(["client-0", "client-0"]);
    expect(c.getState().outbox).toEqual([]);
  });

  it("delivers messages queued while offline in the order they were written", async () => {
    const sent: string[] = [];
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "POST /api/channels/c1/messages": (body) => {
        const { clientId, body: text } = body as { clientId: string; body: string };
        sent.push(text);
        return json({ message: msg(`m${sent.length}`, { clientId, body: text }) }, 201);
      },
    });
    await c.start(); // snapshot loaded, socket not open yet
    for (const text of ["one", "two", "three"]) c.sendMessage("c1", text);
    expect(sent).toEqual([]);
    FakeSocket.last!.onopen!();
    for (let i = 0; i < 6; i++) await tick();
    expect(sent).toEqual(["one", "two", "three"]);
    expect(c.getState().outbox).toEqual([]);
  });

  it("marks a send failed when the server rejects it", async () => {
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "POST /api/channels/c1/messages": () => json({ error: "Channel not found" }, 404),
    });
    await online(c);
    c.sendMessage("c1", "hi");
    await tick();
    await tick();
    expect(c.getState().outbox[0]).toMatchObject({ state: "failed", error: "Channel not found" });
  });

  it("lets the user retry a rejected send", async () => {
    let ok = false;
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "POST /api/channels/c1/messages": (body) =>
        ok
          ? json({ message: msg("m1", { clientId: (body as { clientId: string }).clientId }) }, 201)
          : json({ error: "nope" }, 400),
    });
    await online(c);
    c.sendMessage("c1", "hi");
    await tick();
    await tick();
    ok = true;
    c.retrySend("client-0");
    await tick();
    await tick();
    expect(c.getState().outbox).toEqual([]);
  });

  it("undoes a refused change and says why", async () => {
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "GET /api/channels/c1/messages": () => json({ messages: [msg("a1")], hasMore: false }),
      "PATCH /api/messages/a1": () => json({ error: "Only the author can change a message" }, 403),
    });
    await online(c);
    c.openChannel("c1");
    await tick();
    c.editMessage("a1", "changed");
    expect(selectTimeline(c.getState(), "c1")[0]!.body).toBe("changed");
    await tick();
    await tick();
    expect(selectTimeline(c.getState(), "c1")[0]!.body).toBe("a1");
    expect(c.getState().notice).toMatch(/Only the author/);
  });

  it("loads history back to a linked message and opens its thread", async () => {
    const pages = [
      { messages: [msg("m5"), msg("m6")], hasMore: true },
      { messages: [msg("m3"), msg("m4")], hasMore: true },
      { messages: [msg("m1"), msg("m2")], hasMore: false },
    ];
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "GET /api/messages/m9": () => json({ message: msg("m9", { parentId: "m3" }) }),
      "GET /api/channels/c1/messages": () => json(pages.shift()),
    });
    await online(c);
    await c.showMessage("c1", "m9");
    expect(c.getState()).toMatchObject({ activeChannelId: "c1", openThreadId: "m3", targetId: "m9" });
    expect(c.getState().timelines.c1!.ids).toEqual(["m3", "m4", "m5", "m6"]);
  });

  it("refuses malformed responses", async () => {
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "POST /api/channels": () => json({ channel: { id: 5 } }, 201),
    });
    await online(c);
    await expect(c.createChannel("x")).rejects.toThrow(/unexpected/);
  });
});
