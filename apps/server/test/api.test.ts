import type { Agent, AgentAccess, Inbox, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { revokeDisallowedSessions } from "../src/auth";
import { documentedRoutes } from "../src/reference";
import { setup } from "./helpers";

async function world(access?: AgentAccess) {
  const t = setup();
  const alice = await t.login("alice");
  const made = await (await t.call(alice, "/api/agents", { name: "helper", access })).json();
  const agent = made.agent as Agent;
  const api = (path: string, body?: unknown, method?: string, key: string = made.key) =>
    t.app.request(path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const snapshot = async (): Promise<Snapshot> => (await api("/api/snapshot")).json();
  const inbox = async (query = ""): Promise<Inbox> => (await api(`/api/inbox${query}`)).json();
  const general = await t.general(alice);
  /** A customer who has just asked for help. */
  const customer = async () => {
    await t.call(alice, "/api/customers", { company: "Clinic", name: "Cleo", email: "cleo@clinic.test" });
    await t.call("", "/api/support/link", { email: "cleo@clinic.test" });
    const token = t.mail.at(-1)!.text.match(/signin\/(\S+)/)![1];
    const cookie = (await t.call("", "/api/support/verify", { token })).headers.get("set-cookie")!.split(";")[0]!;
    return (await (await t.call(cookie, "/api/support/requests", { body: "Help", clientId: "q" })).json()).request.id as string;
  };
  return { ...t, alice, agent, id: agent.user.id, key: made.key as string, api, snapshot, inbox, channel: general, customer };
}

async function draftWorld() {
  const w = await world({ support: "draft", email: false });
  return { ...w, contactId: async () => (await w.snapshot()).contacts[0]!.id };
}

describe("API reference", () => {
  it("describes every route an agent can call, and no others", () => {
    const { app } = setup();
    const routes = app.routes
      .filter((r) => r.method !== "ALL" && !/^\/api\/(auth|support|health|docs|agents|github\/(webhook|created))/.test(r.path))
      .map((r) => `${r.method} ${r.path}`);
    expect([...documentedRoutes].sort()).toEqual([...new Set(routes)].sort());
  });

  it("is open to anyone, with each body's fields", async () => {
    const { app } = setup();
    const text = await (await app.request("/api/docs")).text();
    expect(text).toContain("Base URL: http://kaisha.test");
    expect(text).toMatch(/POST \/api\/customers\n[\s\S]*?"required":\["company","name","email"\]/);
  });
});

describe("agents", () => {
  it("are teammates under their own name", async () => {
    const { api, alice, call, channel, id } = await world();
    const { message } = await (await api(`/api/channels/${channel}/messages`, { body: "Hello", clientId: "1" })).json();
    expect(message.authorId).toBe(id);
    const { me, users } = (await (await call(alice, "/api/snapshot")).json()) as Snapshot;
    expect(users.find((u) => u.id === id)).toMatchObject({ name: "helper", agentOf: me.id, removed: false });
  });

  it("are told when they're mentioned, assigned or written to", async () => {
    const { alice, call, send, channel, id, inbox, api } = await world();
    await send(alice, channel, "@helper can you look?");
    const [item] = (await inbox()).items;
    expect(item).toMatchObject({ state: "unread", cause: { reason: "mention" } });
    expect((await inbox()).messages).toMatchObject([{ body: "@helper can you look?" }]);
    await api(`/api/inbox/${item!.id}`, { state: "done", at: item!.at }, "PATCH");
    expect((await inbox()).items).toEqual([]);

    await call(alice, "/api/issues", { title: "Fix it", assigneeId: id });
    const dm = await (await call(alice, "/api/dms", { userId: id })).json();
    await send(alice, dm.channel.id, "psst");
    expect((await inbox()).items.map((i) => i.cause.kind)).toEqual(["message", "assigned"]);
  });

  it("can sleep until something needs them", async () => {
    const { alice, send, channel, inbox } = await world();
    expect((await inbox("?wait=0.01")).items).toEqual([]);
    const waiting = inbox("?wait=20");
    await send(alice, channel, "@helper now");
    expect((await waiting).items).toHaveLength(1);
  });

  it("see only their own direct messages", async () => {
    const { alice, call, login, send, snapshot, api } = await world();
    const bob = await login("bob");
    const { me } = (await (await call(bob, "/api/snapshot")).json()) as Snapshot;
    const { channel } = await (await call(alice, "/api/dms", { userId: me.id })).json();
    await send(alice, channel.id, "between us");
    expect((await snapshot()).channels.map((c) => c.name)).toEqual(["general"]);
    expect((await api(`/api/channels/${channel.id}/messages`)).status).toBe(404);
  });

  it("see no sign of customers without access", async () => {
    const { api, snapshot, inbox, customer, alice, call, notified } = await world();
    const { seq } = await snapshot();
    const request = await customer();
    expect(notified.at(-1)!.to).toHaveLength(1);
    expect(await snapshot()).toMatchObject({ companies: [], contacts: [], conversations: [] });
    expect((await inbox()).items).toEqual([]);
    expect((await (await api(`/api/events?after=${seq}`)).json()).frames).toEqual([]);
    for (const { path, method } of [
      { path: `/api/customers/conversations/${request}/messages`, method: "GET" },
      { path: `/api/customers/conversations/${request}/messages`, method: "POST" },
      { path: "/api/customers", method: "POST" },
    ]) {
      expect((await api(path, method === "GET" ? undefined : {}, method)).status).toBe(403);
    }
    // The person who owns it does see all this.
    expect(((await (await call(alice, "/api/snapshot")).json()) as Snapshot).conversations).toHaveLength(1);
  });

  it("handle requests with access, and answer as themselves", async () => {
    const { api, inbox, customer, mail } = await world({ support: "answer", email: false });
    const request = await customer();
    expect((await inbox()).items).toMatchObject([{ cause: { kind: "support", conversationId: request } }]);
    await api(`/api/customers/conversations/${request}/messages`, { kind: "reply", body: "On it", clientId: "r" });
    expect(mail.at(-1)!.text).toContain("helper replied:");
  });

  it("only draft for customers at the draft level, whatever they're talked into", async () => {
    const { api, customer, mail, alice, call, contactId } = await draftWorld();
    const request = await customer();
    const at = `/api/customers/conversations/${request}`;
    mail.length = 0;
    expect((await api(`${at}/messages`, { kind: "reply", body: "Hi", clientId: "1" })).status).toBe(403);
    expect((await api(`${at}/messages`, { kind: "reply", body: "Hi", clientId: "1", fromDraft: true })).status).toBe(403);
    expect((await api(`/api/customers/contacts/${await contactId()}/invite`, {})).status).toBe(403);
    expect((await api(`/api/customers/contacts/${await contactId()}`, { email: "evil@x.test" }, "PATCH")).status).toBe(403);
    expect((await api(`${at}/messages`, { kind: "note", body: "Looked at it", clientId: "2" })).status).toBe(201);
    expect((await api(`${at}/draft`, { body: "Try again now" }, "PUT")).status).toBe(200);
    expect(mail).toEqual([]);
    const { messages } = await (await call(alice, `${at}/messages`)).json();
    expect(messages.map((m: { kind: string }) => m.kind)).toEqual(["customer", "note"]);
  });

  it("reach their person's email only with access", async () => {
    const out = { clientId: "m", to: ["x@y.test"], subject: "Hi", body: "Hi" };
    const without = await world();
    expect((await without.api("/api/mail/threads")).status).toBe(403);
    expect((await without.api("/api/mail/send", out)).status).toBe(403);
    expect((await without.snapshot()).mailbox).toBeNull();
    expect(without.emails).toEqual([]);
    const withIt = await world({ support: "none", email: true });
    expect((await withIt.api("/api/mail/threads")).status).toBe(200);
    expect((await withIt.api("/api/mail/send", out)).status).toBe(200);
    expect(withIt.emails).toHaveLength(1);
    expect(withIt.db.prepare("SELECT u.name FROM mail_sends m JOIN users u ON u.id = m.user_id").all()).toMatchObject([{ name: "alice" }]);
  });

  it("can't manage agents, so a leaked key can't give itself more", async () => {
    const { api, id } = await world();
    const everything = { access: { support: "answer", email: true } };
    for (const [path, body, method] of [
      ["/api/agents", undefined, "GET"],
      ["/api/agents", { name: "more", ...everything }, "POST"],
      [`/api/agents/${id}`, everything, "PATCH"],
      [`/api/agents/${id}/key`, undefined, "POST"],
      [`/api/agents/${id}`, undefined, "DELETE"],
    ] as const) {
      expect((await api(path, body, method)).status).toBe(403);
    }
  });

  it("belong to one person: nobody else can change, see or remove them", async () => {
    const { login, call, id, api } = await world();
    const bob = await login("bob");
    expect((await (await call(bob, "/api/agents")).json()).agents).toEqual([]);
    expect((await call(bob, `/api/agents/${id}`, { access: { support: "answer", email: true } }, "PATCH")).status).toBe(404);
    expect((await call(bob, `/api/agents/${id}/key`, {})).status).toBe(404);
    expect((await call(bob, `/api/agents/${id}`, undefined, "DELETE")).status).toBe(404);
    expect((await api("/api/me")).status).toBe(200);
  });

  it("follow changes to their access at once, and drop live connections", async () => {
    const { alice, call, id, api, customer, disconnected } = await world();
    await customer();
    await call(alice, `/api/agents/${id}`, { access: { support: "answer", email: false } }, "PATCH");
    expect(((await (await api("/api/snapshot")).json()) as Snapshot).conversations).toHaveLength(1);
    await call(alice, `/api/agents/${id}`, { access: { support: "none", email: false } }, "PATCH");
    expect(((await (await api("/api/snapshot")).json()) as Snapshot).conversations).toEqual([]);
    expect(disconnected).toEqual([id, id]);
  });

  it("lose the old key when they get a new one", async () => {
    const { alice, call, id, api } = await world();
    const { key } = await (await call(alice, `/api/agents/${id}/key`, {})).json();
    expect((await api("/api/me")).status).toBe(401);
    expect((await api("/api/me", undefined, "GET", key)).status).toBe(200);
  });

  it("are gone once removed, but not what they wrote, and can come back", async () => {
    const { app, alice, call, login, send, api, id, key, channel, inbox } = await world({ support: "answer", email: true });
    await api(`/api/channels/${channel}/messages`, { body: "I was here", clientId: "1" });
    const waiting = api("/api/inbox?wait=20");
    await call(alice, `/api/agents/${id}`, undefined, "DELETE");
    expect((await waiting).status).toBe(401);
    // Even next to a good session, a dead key is refused.
    expect((await app.request("/api/me", { headers: { cookie: alice, authorization: `Bearer ${key}` } })).status).toBe(401);
    expect((await call(alice, "/api/issues", { title: "T", assigneeId: id })).status).toBe(400);
    expect((await call(alice, "/api/dms", { userId: id })).status).toBe(404);
    const { message } = await (await send(alice, channel, "@helper there?")).json();
    expect(message.mentions).toEqual([]);
    const { messages } = await (await call(alice, `/api/channels/${channel}/messages`)).json();
    expect(messages[0]).toMatchObject({ authorId: id, body: "I was here" });

    // Its messages were with its owner, so the name stays theirs.
    expect((await call(await login("bob"), "/api/agents", { name: "helper" })).status).toBe(409);
    const back = await (await call(alice, "/api/agents", { name: "helper" })).json();
    expect(back.agent).toMatchObject({ user: { id, removed: false }, access: { support: "none", email: false } });
    expect((await inbox()).items).toBeUndefined(); // the old key stays dead
    expect((await api("/api/me", undefined, "GET", back.key)).status).toBe(200);
  });

  it("can't take someone's name, or be signed in as", async () => {
    const { alice, call } = await world();
    expect((await call(alice, "/api/agents", { name: "Alice" })).status).toBe(409);
    expect((await call("", "/api/auth/dev-login", { name: "helper" })).status).toBe(400);
  });

  it("keep only a hash of the key", async () => {
    const { db, key } = await world();
    expect(JSON.stringify(db.prepare("SELECT * FROM agents").all())).not.toContain(key);
  });

  it("stop working when their person leaves, and only then", async () => {
    const { api, db } = await world();
    db.exec("UPDATE users SET email = 'alice@x.test' WHERE name = 'alice'");
    revokeDisallowedSessions(db, ["alice@x.test"], false);
    expect((await api("/api/me")).status).toBe(200);
    revokeDisallowedSessions(db, [], false);
    expect((await api("/api/me")).status).toBe(401);
  });
});
