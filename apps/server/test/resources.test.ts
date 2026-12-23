import type { Resource, Snapshot } from "@kaisha/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUIET_MS, resourceRoutes } from "../src/resources";
import { setup } from "./helpers";

async function world() {
  const t = setup();
  const [alice, bob] = [await t.login("alice"), await t.login("bob")];
  const create = async (title: string, body = "", who = alice): Promise<Resource> => (await (await t.call(who, "/api/resources", { title, body })).json()).resource;
  const patch = (who: string, id: string, change: unknown) => t.call(who, `/api/resources/${id}`, change, "PATCH");
  const listed = async (who = alice) => ((await (await t.call(who, "/api/snapshot")).json()) as Snapshot).resources;
  return { ...t, alice, bob, create, patch, listed };
}

describe("resources", () => {
  it("shows everyone what was written, live and in the snapshot", async () => {
    const { bob, create, patch, listed, frames } = await world();
    const made = await create("  How we deploy ", "# Steps");
    expect(made).toMatchObject({ version: 1, title: "How we deploy", body: "# Steps" });
    expect(frames.at(-1)).toMatchObject({ event: { type: "resource.saved", resource: made } });
    const { resource } = await (await patch(bob, made.id, { title: "Deploying", text: { body: "# Steps\n\n1. Test", basedOn: 1 } })).json();
    expect(resource).toMatchObject({ version: 2, title: "Deploying", body: "# Steps\n\n1. Test", creatorId: made.creatorId });
    expect(resource.editorId).not.toBe(made.editorId);
    expect(await listed(bob)).toEqual([resource]);
    expect((await patch(bob, made.id, { title: " " })).status).toBe(400);
  });

  it("refuses to write over what someone else wrote", async () => {
    const { alice, bob, create, patch, listed } = await world();
    const { id } = await create("Plan", "one");
    expect((await patch(bob, id, { text: { body: "two", basedOn: 1 } })).status).toBe(200);
    const refused = await patch(alice, id, { text: { body: "three", basedOn: 1 } });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("bob changed this");
    expect((await listed())[0]!.body).toBe("two");
    // The same text again, as when the answer to the first try got lost.
    expect((await (await patch(bob, id, { text: { body: "two", basedOn: 1 } })).json()).resource.version).toBe(2);
  });

  it("lets one person rename it while another writes", async () => {
    const { alice, bob, create, patch, listed } = await world();
    const { id } = await create("Plan", "one");
    await patch(bob, id, { title: "The plan" });
    expect((await patch(alice, id, { text: { body: "two", basedOn: 1 } })).status).toBe(200);
    expect(await listed()).toMatchObject([{ title: "The plan", body: "two", version: 3 }]);
  });

  it("keeps only the latest version in the event log", async () => {
    const { alice, create, patch, call, db } = await world();
    const { id } = await create("Plan");
    for (let n = 1; n <= 5; n++) await patch(alice, id, { text: { body: `v${n}`, basedOn: n } });
    const logged = () => (db.prepare("SELECT event FROM events WHERE event LIKE '%resource%'").all() as { event: string }[]).map((e) => JSON.parse(e.event));
    expect(logged()).toMatchObject([{ type: "resource.saved", resource: { body: "v5" } }]);
    await call(alice, `/api/resources/${id}`, undefined, "DELETE");
    expect(logged()).toEqual([{ type: "resource.removed", resourceId: id }]);
  });

  it("is deleted by people, and by agents only if they made it", async () => {
    const { app, alice, bob, call, create, patch, listed } = await world();
    const { key } = await (await call(alice, "/api/agents", { name: "helper" })).json();
    const agent = (path: string, method: string, body?: unknown) =>
      app.request(path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body && JSON.stringify(body) } as RequestInit);
    const theirs = await create("Plan");
    const own = (await (await agent("/api/resources", "POST", { title: "Notes", body: "" })).json()).resource as Resource;
    expect((await agent(`/api/resources/${theirs.id}`, "DELETE")).status).toBe(403);
    expect((await agent(`/api/resources/${own.id}`, "DELETE")).status).toBe(200);
    expect((await agent(`/api/resources/${own.id}`, "DELETE")).status).toBe(200); // retried
    expect((await call(bob, `/api/resources/${theirs.id}`, undefined, "DELETE")).status).toBe(200);
    expect(await listed()).toEqual([]);
    expect((await patch(alice, theirs.id, { title: "Back" })).status).toBe(404);
  });

  it("names others, and is named, by id", async () => {
    const { alice, call, send, general, create } = await world();
    const { company } = await (await call(alice, "/api/customers", { company: "Acme", name: "Jo", email: "jo@x.test" })).json();
    const plan = await create("Plan", `For <company:${company.id}|Acme>, see KAI-1`);
    expect(plan.body).toBe(`For <company:${company.id}>, see KAI-1`);
    await call(alice, "/api/issues", { title: "Do it", description: `As in <resource:${plan.id}|Plan>` });
    await send(alice, await general(alice), `Read <resource:${plan.id}>`);
    const of = async (what: string) => (await (await call(alice, `/api/mentions?of=${what}`)).json()).mentions.map((m: { kind: string }) => m.kind);
    expect(await of(`company:${company.id}`)).toEqual(["resource"]);
    expect(await of("KAI-1")).toEqual(["resource"]);
    expect((await of(`resource:${plan.id}`)).sort()).toEqual(["issue", "message"]);
  });
});

describe("being named in a resource", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => void vi.useRealTimers());

  async function writing() {
    const t = await world();
    const { users } = (await (await t.call(t.alice, "/api/snapshot")).json()) as Snapshot;
    const idOf = (name: string) => users.find((u) => u.name === name)!.id;
    const inbox = async (who: string) => ((await (await t.call(who, "/api/snapshot")).json()) as Snapshot).inbox.items;
    /** Each save builds on the last. */
    const write = async (who: string, id: string, body: string) => {
      const { version } = (await t.listed()).find((r) => r.id === id)!;
      expect((await t.patch(who, id, { text: { body, basedOn: version } })).status).toBe(200);
    };
    return { ...t, idOf, inbox, write, titles: () => t.notified.map((n) => n.notification.title) };
  }

  it("is told once, when the writing has stopped", async () => {
    const { alice, bob, create, write, inbox, idOf, notified, patch } = await writing();
    const { id } = await create("Plan", "Hello");
    await write(alice, id, "Hello\n- @bob");
    vi.advanceTimersByTime(QUIET_MS - 1);
    await write(alice, id, "Hello\n- @bob checks this");
    vi.advanceTimersByTime(QUIET_MS - 1);
    expect(notified).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(notified).toEqual([{ to: [idOf("bob")], notification: { title: "alice mentioned you in Plan", body: "@bob checks this", url: `/#/resources/${id}`, tag: id } }]);
    expect(await inbox(bob)).toMatchObject([{ actorId: idOf("alice"), state: "unread", cause: { kind: "resource", resourceId: id } }]);
    // Neither more text, a new title, nor taking the name out and putting it back repeats it.
    for (const body of ["@bob checks this today", "", "@bob again"]) await write(alice, id, body);
    await patch(alice, id, { title: "The plan" });
    vi.advanceTimersByTime(QUIET_MS);
    expect(notified.length).toBe(1);
  });

  it("isn't told of a name that was only there on the way to another, or of their own", async () => {
    const { login, alice, create, write, titles, notified } = await writing();
    await login("bob-junior");
    const { id } = await create("Plan");
    await write(alice, id, "@bob");
    await write(alice, id, "@bob-junior, @alice and `@bob`");
    vi.advanceTimersByTime(QUIET_MS);
    expect(titles()).toEqual(["alice mentioned you in Plan"]);
    expect(notified[0]!.to.length).toBe(1);
  });

  it("knows who named whom when several write", async () => {
    const { alice, bob, create, write, titles } = await writing();
    const { id } = await create("Plan", "By @alice");
    await write(alice, id, "By @alice and @bob");
    await write(bob, id, "By @alice and @bob, done");
    vi.advanceTimersByTime(QUIET_MS);
    expect(titles()).toEqual(["alice mentioned you in Plan"]); // alice named herself
  });

  it("is still told after a restart", async () => {
    const { create, db, live, notified } = await writing();
    await create("Plan", "@bob");
    vi.clearAllTimers();
    const told: string[] = [];
    resourceRoutes({ db, live, notify: (_to, n) => void told.push(n.title) });
    vi.advanceTimersByTime(QUIET_MS);
    expect([told, notified]).toEqual([["alice mentioned you in Plan"], []]);
  });

  it("has nothing left to see once it's deleted", async () => {
    const { alice, bob, create, call, inbox, notified } = await writing();
    const [told, untold] = [await create("One", "@bob"), await create("Two")];
    vi.advanceTimersByTime(QUIET_MS);
    expect((await inbox(bob)).length).toBe(1);
    await call(alice, `/api/resources/${told.id}`, undefined, "DELETE");
    expect(await inbox(bob)).toEqual([]);
    await call(alice, `/api/resources/${untold.id}`, { text: { body: "@bob", basedOn: 1 } }, "PATCH");
    await call(alice, `/api/resources/${untold.id}`, undefined, "DELETE");
    vi.advanceTimersByTime(QUIET_MS);
    expect(notified.length).toBe(1);
  });
});
