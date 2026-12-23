import type { AgentAccess, NamedIn, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { setup } from "./helpers";

async function world() {
  const t = setup();
  const [alice, bob] = [await t.login("alice"), await t.login("bob")];
  const add = async (company: string, name: string) =>
    (await t.call(alice, "/api/customers", { company, name, email: `${name}@x.test` })).json() as Promise<{ company: { id: string }; contact: { id: string } }>;
  const acme = await add("Acme Physio", "Jo");
  const issue = async (title: string, description = "") => (await (await t.call(alice, "/api/issues", { title, description })).json()).issue as Snapshot["issues"][number];
  /** A key of alice's agent. */
  const agent = async (name: string, access?: AgentAccess) => {
    const { key } = await (await t.call(alice, "/api/agents", { name, access })).json();
    return (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
      t.app.request(path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  const where = async (who: string, of: string) => {
    const { mentions } = (await (await t.call(who, `/api/mentions?of=${encodeURIComponent(of)}`)).json()) as { mentions: NamedIn[] };
    return mentions.map((m) => {
      switch (m.kind) {
        case "message":
          return m.message.body;
        case "issue":
          return `KAI-${m.issue.number}`;
        case "note":
          return `note: ${m.note.body}`;
        case "resource":
          return `resource: ${m.resource.title}`;
      }
    });
  };
  /** A request from Jo, made the way customers do. */
  const ask = async (body: string): Promise<{ id: string; jo: string }> => {
    await t.call("", "/api/support/link", { email: "Jo@x.test" });
    const token = t.mail.at(-1)!.text.match(/#\/signin\/(\S+)/)![1];
    const jo = (await t.call("", "/api/support/verify", { token })).headers.get("set-cookie")!.split(";")[0]!;
    const { request } = await (await t.call(jo, "/api/support/requests", { body, clientId: body })).json();
    return { id: request.id, jo };
  };
  return { ...t, alice, bob, add, acme, issue, agent, where, ask, channel: await t.general(alice) };
}

describe("mentions of issues and customers", () => {
  it("finds where an issue is named", async () => {
    const { alice, bob, call, send, channel, issue, where } = await world();
    const first = await issue("One");
    await issue("Two", "After KAI-1");
    for (let n = 3; n <= 10; n++) await issue(`No ${n}`);
    await send(alice, channel, "KAI-10 is not it");
    await send(alice, channel, "Look at KAI-1.");
    await send(alice, first.channelId, "KAI-1 itself");
    const { message } = await (await send(alice, channel, "KAI-1 and gone")).json();
    await call(alice, `/api/messages/${message.id}`, undefined, "DELETE");
    const dm = (await (await call(alice, "/api/dms", { userId: (await (await call(alice, "/api/me")).json()).user.id })).json()).channel;
    await send(alice, dm.id, "Secretly KAI-1");
    expect(await where(alice, "KAI-1")).toEqual(["Secretly KAI-1", "Look at KAI-1.", "KAI-2"]);
    expect(await where(bob, "kai-1")).toEqual(["Look at KAI-1.", "KAI-2"]);
    expect((await call(alice, "/api/mentions?of=KAI-99")).status).toBe(404);
    expect((await call(alice, "/api/mentions?of=alice")).status).toBe(400);
  });

  it("finds a company through its people and what they asked", async () => {
    const { alice, call, send, channel, acme, add, issue, where, ask } = await world();
    const other = await add("Other", "Kim");
    const { id } = await ask("It won't ring");
    await send(alice, channel, `<company:${acme.company.id}> called`);
    await issue("Ring", `For <person:${acme.contact.id}>`);
    await call(alice, `/api/customers/conversations/${id}/messages`, { kind: "note", body: `Like <request:${id}>, see KAI-1`, clientId: "n" });
    await send(alice, channel, `Not <company:${other.company.id}>`);
    expect(await where(alice, `company:${acme.company.id}`)).toEqual([`note: Like <request:${id}>, see KAI-1`, "KAI-1", `<company:${acme.company.id}> called`]);
    expect(await where(alice, `person:${acme.contact.id}`)).toEqual(["KAI-1"]);
    expect(await where(alice, "KAI-1")).toEqual([`note: Like <request:${id}>, see KAI-1`]);
    expect(await where(alice, `request:${id}`)).toEqual([]); // its own note
    expect((await call(alice, "/api/mentions?of=company:nope")).status).toBe(404);
  });

  it("keeps names out of what's stored, and puts them in notifications", async () => {
    const { alice, bob, call, send, channel, acme, issue, frames, notified } = await world();
    const named = `@bob <company:${acme.company.id}|Acme Physio> called`;
    const { message } = await (await send(alice, channel, named)).json();
    const stored = `@bob <company:${acme.company.id}> called`;
    expect(message.body).toBe(stored);
    expect(notified.at(-1)!.notification.body).toBe("@bob Acme Physio called");
    expect((await (await call(alice, `/api/messages/${message.id}`, { body: `${named}!` }, "PATCH")).json()).message.body).toBe(`${stored}!`);
    expect((await issue("Call", named)).description).toBe(stored);
    expect(JSON.stringify(frames.slice(-3))).not.toContain("Acme Physio");
    await call(bob, `/api/customers/companies/${acme.company.id}`, { name: "Acme Two" }, "PATCH");
    await send(alice, channel, stored);
    expect(notified.at(-1)!.notification.body).toBe("@bob Acme Two called");
  });

  it("finds messages by the name of a customer in them", async () => {
    const { alice, call, send, channel, acme, agent } = await world();
    await send(alice, channel, `<company:${acme.company.id}> wants an invoice`);
    await send(alice, channel, "Another invoice");
    const found = async (q: string) => (await (await call(alice, `/api/search?q=${q}`)).json()).messages.length;
    expect([await found("physio"), await found("acme+invoice"), await found("invoice"), await found("acme+refund")]).toEqual([1, 1, 2, 0]);
    const blind = await agent("blind");
    expect((await (await blind("/api/search?q=physio")).json()).messages).toEqual([]);
  });

  it("never sends a customer an id", async () => {
    const { alice, call, ask, acme, mail } = await world();
    const { id, jo } = await ask("Help");
    mail.length = 0;
    const text = `Like <company:${acme.company.id}|Acme Physio>`;
    const res = await call(alice, `/api/customers/conversations/${id}/messages`, { kind: "reply", body: text, clientId: "r" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Write what they should read");
    expect((await call(alice, `/api/customers/conversations/${id}/draft`, { body: text }, "PUT")).status).toBe(400);
    await call(alice, `/api/customers/conversations/${id}/messages`, { kind: "note", body: text, clientId: "n" });
    expect(await (await call(jo, `/api/support/requests/${id}`)).text()).not.toContain("company:");
    expect(mail).toEqual([]);
  });

  it("tells agents without support access nothing about customers", async () => {
    const { alice, call, ask, send, channel, issue, acme, agent } = await world();
    const { id } = await ask("Help");
    await issue("One");
    await call(alice, `/api/customers/conversations/${id}/messages`, { kind: "note", body: "See KAI-1", clientId: "n" });
    await send(alice, channel, `<company:${acme.company.id}> called`);
    const [blind, trusted] = [await agent("blind"), await agent("trusted", { support: "draft", email: false })];
    expect((await blind(`/api/mentions?of=company:${acme.company.id}`)).status).toBe(403);
    expect((await (await blind("/api/mentions?of=KAI-1")).json()).mentions).toEqual([]);
    expect((await (await trusted("/api/mentions?of=KAI-1")).json()).mentions).toHaveLength(1);
  });
});
