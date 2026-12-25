import type { Message, Resource, Snapshot } from "@kaisha/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KaishaClient } from "../src/client";
import { selectAlert, selectSupportMessages, selectTimeline } from "../src/model";

const me = { id: "me", name: "me", createdAt: 0, agentOf: null, removed: false };
const snapshot: Snapshot = { me, users: [me], channels: [{ id: "c1", name: "general", members: null, createdAt: 0 }], issues: [], unread: {}, inbox: { items: [], messages: [] }, mailbox: null, companies: [], contacts: [], conversations: [], resources: [], code: [], repos: [], alerts: null, calls: null, seq: 0 };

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

// A client left running reconnects during a later test, and its socket would become `FakeSocket.last`.
const running: KaishaClient[] = [];
afterEach(() => running.splice(0).forEach((c) => c.stop()));

function client(routes: Record<string, Handler>) {
  let ids = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(url).split("?")[0]}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: key }), { status: 404 });
    return handler(init?.body ? JSON.parse(String(init.body)) : undefined);
  }) as typeof fetch;
  const c = new KaishaClient({
    wsUrl: "ws://test/ws",
    fetch: fetchImpl,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    newClientId: () => `client-${ids++}`,
    now: () => 0,
  });
  running.push(c);
  return c;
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

  it("keeps support messages that arrive while the conversation is loading", async () => {
    const conversation = { id: "s1", version: 1, contactId: "p", subject: "Help", status: "open", preview: "", at: 0, waiting: true, createdAt: 0 };
    const line = (id: string) => ({ id, conversationId: "s1", kind: "customer", authorId: "p", clientId: id, body: id, createdAt: 0 });
    let respond = (_: Response) => {};
    const c = client({
      "GET /api/snapshot": () => json({ ...snapshot, conversations: [conversation] }),
      "GET /api/customers/conversations/s1/messages": () => new Promise<Response>((r) => (respond = r)),
    });
    await online(c);
    c.openConversation("s1");
    FakeSocket.last!.onmessage!({ data: JSON.stringify({ type: "event", seq: 1, event: { type: "support.message", message: line("m2") } }) });
    respond(json({ messages: [line("m1")] }));
    await tick();
    expect(selectSupportMessages(c.getState(), "s1").map((m) => m.body)).toEqual(["m1", "m2"]);
  });

  it("shows an answer at once, and offers it again if the server fails", async () => {
    let status = 500;
    const sent: unknown[] = [];
    const c = client({
      "GET /api/snapshot": () => json(snapshot),
      "POST /api/customers/conversations/s1/messages": (body) => {
        sent.push(body);
        const message = { ...(body as object), id: "m1", conversationId: "s1", authorId: me.id, createdAt: 0 };
        return status === 200 ? json({ message }) : json({ error: "Oops" }, status);
      },
    });
    await online(c);
    c.answer("s1", "reply", " Hi ");
    expect(selectSupportMessages(c.getState(), "s1")).toMatchObject([{ kind: "reply", body: "Hi", state: "sending" }]);
    await tick();
    const [failed] = selectSupportMessages(c.getState(), "s1");
    expect(failed).toMatchObject({ body: "Hi", state: "failed", error: "Oops" });
    status = 200;
    c.retrySend(failed!.clientId);
    await tick();
    expect(sent[1]).toEqual(sent[0]);
    expect(selectSupportMessages(c.getState(), "s1")).toMatchObject([{ id: "m1", body: "Hi" }]);
    expect(c.getState().outbox).toEqual([]);
  });

  it("switches an alert at once, and back if the server refuses", async () => {
    let refuse = false;
    const c = client({
      "GET /api/snapshot": () => json({ ...snapshot, alerts: [] }),
      "PUT /api/alerts/c1": () => json({ alerts: ["c1"] }),
      "DELETE /api/alerts/c1": () => (refuse ? json({ error: "No" }, 403) : json({ alerts: [] })),
    });
    expect(selectAlert(c.getState(), "c1")).toBeNull();
    await online(c);
    expect(selectAlert(c.getState(), "c1")).toBe(false);
    c.setAlert("c1", true);
    expect(selectAlert(c.getState(), "c1")).toBe(true);
    await tick();
    expect(c.getState()).toMatchObject({ alerts: ["c1"], changes: [] });
    refuse = true;
    c.setAlert("c1", false);
    expect(selectAlert(c.getState(), "c1")).toBe(false);
    await tick();
    expect(selectAlert(c.getState(), "c1")).toBe(true);
    // Switched on another device.
    FakeSocket.last!.onmessage!({ data: JSON.stringify({ type: "event", seq: 99, event: { type: "alerts.changed", channelIds: ["c2"] } }) });
    expect([selectAlert(c.getState(), "c1"), selectAlert(c.getState(), "c2")]).toEqual([false, true]);
  });
});

describe("writing a resource", () => {
  const plan: Resource = { id: "r1", version: 1, title: "Plan", body: "one", creatorId: "me", editorId: "me", createdAt: 0, updatedAt: 0 };
  type Patch = { title?: string; text?: { body: string; basedOn: number } };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** `answer` says how each save goes. */
  async function writing(answer: (patch: Patch, n: number) => Response | Promise<Response>) {
    const sent: Patch[] = [];
    const c = client({
      "GET /api/snapshot": () => json({ ...snapshot, resources: [plan] }),
      "PATCH /api/resources/r1": (body) => answer(body as Patch, sent.push(body as Patch)),
    });
    await c.start();
    FakeSocket.last!.onopen!();
    await vi.advanceTimersByTimeAsync(0);
    const event = (resource: Resource) => FakeSocket.last!.onmessage!({ data: JSON.stringify({ type: "event", seq: resource.version, event: { type: "resource.saved", resource } }) });
    return { c, sent, event, unsaved: () => c.getState().unsaved.r1, pause: () => vi.advanceTimersByTimeAsync(900) };
  }
  const saved = (body: string, version: number) => json({ resource: { ...plan, body, version } });

  it("saves once typing pauses", async () => {
    const { c, sent, unsaved, pause } = await writing(({ text }) => saved(text!.body, 2));
    for (const body of ["one t", "one tw", "one two"]) {
      c.writeResource("r1", body);
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(sent).toEqual([]);
    await pause();
    expect(sent).toEqual([{ text: { body: "one two", basedOn: 1 } }]);
    expect(unsaved()).toBeUndefined();
    expect(c.getState().resources.r1!.body).toBe("one two");
  });

  it("saves what was typed during a save after it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { c, sent, unsaved, pause } = await writing(async ({ text }, n) => {
      if (n === 1) await gate;
      return saved(text!.body, n + 1);
    });
    c.writeResource("r1", "two");
    c.saveNow("r1");
    await vi.advanceTimersByTimeAsync(0);
    c.writeResource("r1", "two and more");
    await pause();
    expect(sent.length).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(unsaved()!.body).toBe("two and more");
    await pause();
    expect(sent[1]).toEqual({ text: { body: "two and more", basedOn: 2 } });
    expect(unsaved()).toBeUndefined();
  });

  it("keeps what was written when someone else was first, until the user decides", async () => {
    const { c, sent, event, unsaved, pause } = await writing(({ text }) => (text!.basedOn < 2 ? json({ error: "bob changed this." }, 409) : saved(text!.body, 3)));
    c.writeResource("r1", "mine");
    event({ ...plan, version: 2, body: "bob's" });
    await pause();
    expect(unsaved()).toMatchObject({ body: "mine", state: "stuck", problem: "bob changed this." });
    c.writeResource("r1", "mine!");
    await pause();
    expect(sent.length).toBe(1); // nothing is sent over it by itself
    c.saveNow("r1");
    await pause();
    expect(sent[1]).toEqual({ text: { body: "mine!", basedOn: 2 } });
    expect(c.getState().resources.r1!.body).toBe("mine!");
  });

  it("goes back to what's saved when dropped", async () => {
    const { c, unsaved, pause } = await writing(() => json({ error: "No" }, 409));
    c.writeResource("r1", "mine");
    await pause();
    c.discardUnsaved("r1");
    expect(unsaved()).toBeUndefined();
    expect(c.getState().resources.r1!.body).toBe("one");
  });

  it("tries again when the server is away", async () => {
    const { c, sent, unsaved, pause } = await writing(({ text }, n) => (n === 1 ? json({ error: "Restarting" }, 502) : saved(text!.body, 2)));
    c.writeResource("r1", "two");
    await pause();
    expect(unsaved()!.body).toBe("two");
    await vi.advanceTimersByTimeAsync(4000);
    expect(sent.length).toBe(2);
    expect(unsaved()).toBeUndefined();
  });
});
