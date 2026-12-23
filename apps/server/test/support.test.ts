import type { Snapshot, SupportHome, SupportMessage, SupportThread } from "@kaisha/protocol";
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { noTools, setup } from "./helpers";

async function world(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup(opts);
  const [a, b] = [await t.login("alice"), await t.login("bob")];
  const snapshot = async (who: string): Promise<Snapshot> => (await t.call(who, "/api/snapshot")).json();
  const add = async (company: string, name: string, email: string) =>
    (await t.call(a, "/api/customers", { company, name, email })).json();
  const linkFor = async (email: string): Promise<string | undefined> => {
    const before = t.mail.length;
    expect((await t.call("", "/api/support/link", { email })).status).toBe(200);
    return t.mail.slice(before)[0]?.text.match(/#\/signin\/(\S+)/)?.[1];
  };
  /** Signs a customer in the way they would. */
  const enter = async (email: string): Promise<string> => {
    const res = await t.call("", "/api/support/verify", { token: await linkFor(email) });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  let n = 0;
  const ask = async (who: string, body: string, clientId = `q${n++}`): Promise<SupportThread> =>
    (await t.call(who, "/api/support/requests", { body, clientId })).json();
  const answer = (who: string, id: string, body: string, kind = "reply", clientId = `t${n++}`) =>
    t.call(who, `/api/customers/conversations/${id}/messages`, { body, kind, clientId });
  const thread = async (who: string, id: string): Promise<SupportThread> =>
    (await t.call(who, `/api/support/requests/${id}`)).json();
  const { contact, company } = await add("Clinic", "Cleo", "cleo@clinic.test");
  const cleo = await enter("cleo@clinic.test");
  t.mail.length = 0;
  return { ...t, a, b, snapshot, add, linkFor, enter, ask, answer, thread, contact, company, cleo };
}

describe("support", () => {
  const send = (app: ReturnType<typeof setup>["app"], path: string, who: string, name = "screen.png", type = "image/png") =>
    app.request(`${path}?name=${name}`, { method: "POST", headers: { cookie: who, "content-type": type }, body: "pixels" });
  const idOf = async (res: Response) => ((await res.json()) as { attachment: { id: string } }).attachment.id;

  it("takes files from a customer, and shows them to the team", async () => {
    const { app, a, call, cleo, ask, snapshot, notified, filesDir } = await world();
    const { request: first } = await ask(cleo, "Help");
    const id = await idOf(await send(app, "/api/support/files", cleo));
    const res = await call(cleo, "/api/support/requests", { body: "", clientId: "f", attachmentIds: [id] });
    const { request, messages } = (await res.json()) as SupportThread;
    expect(request).toMatchObject({ subject: "screen.png", preview: "screen.png" });
    expect(messages).toMatchObject([{ mine: true, body: "", attachments: [{ id, name: "screen.png" }] }]);
    expect(notified.at(-1)).toMatchObject({ notification: { body: "screen.png" } });
    expect((await snapshot(a)).conversations).toHaveLength(2);
    expect(await (await call(a, `/api/files/${id}`)).text()).toBe("pixels");
    expect(await (await call(cleo, `/api/support/files/${id}`)).text()).toBe("pixels");
    // Used up, someone else's, or nothing at all.
    const again = { body: "", clientId: "g", attachmentIds: [id] };
    expect((await call(cleo, `/api/support/requests/${first.id}/messages`, again)).status).toBe(400);
    expect((await call(cleo, `/api/support/requests/${first.id}/messages`, { body: " ", clientId: "h" })).status).toBe(400);
    const ours = await idOf(await send(app, "/api/files", a));
    expect((await call(cleo, `/api/support/requests/${first.id}/messages`, { ...again, attachmentIds: [ours] })).status).toBe(400);
    expect(readdirSync(filesDir)).toHaveLength(2);
  });

  it("sends files with an answer, but keeps those on notes inside", async () => {
    const { app, a, call, cleo, add, enter, ask, thread, mail } = await world();
    await add("Clinic", "Dan", "dan@clinic.test");
    const dan = await enter("dan@clinic.test");
    mail.length = 0;
    const { request } = await ask(cleo, "Help");
    const ids: Record<string, string> = {};
    for (const kind of ["reply", "note"]) {
      ids[kind] = await idOf(await send(app, "/api/files", a, `${kind}.png`));
      expect((await call(cleo, `/api/support/files/${ids[kind]}`)).status).toBe(404); // not sent yet
      const body = { kind, body: "", clientId: kind, attachmentIds: [ids[kind]] };
      expect((await call(a, `/api/customers/conversations/${request.id}/messages`, body)).status).toBe(201);
    }
    const seen = await thread(cleo, request.id);
    expect(seen.messages.map((m) => m.attachments.map((f) => f.name))).toEqual([[], ["reply.png"]]);
    expect(JSON.stringify(seen)).not.toContain("note.png");
    expect((await call(cleo, `/api/support/files/${ids.reply}`)).status).toBe(200);
    expect((await call(cleo, `/api/support/files/${ids.note}`)).status).toBe(404);
    expect((await call(dan, `/api/support/files/${ids.reply}`)).status).toBe(404);
    expect((await call("", `/api/support/files/${ids.reply}`)).status).toBe(401);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text).toContain("There's a file with this.");
  });

  it("gives the team a transcript, and the customer only the recording", async () => {
    const { app, a, call, cleo, thread, frames } = await world({
      media: {
        ...noTools,
        probe: async () => ({ streams: [{ codec_type: "audio", codec_name: "mp3" }], format: {} }),
        convert: async () => {},
        transcribe: async () => "It rings twice",
      },
    });
    const id = await idOf(await send(app, "/api/support/files", cleo, "Voice", "audio/mpeg"));
    const { request } = await (await call(cleo, "/api/support/requests", { body: "", clientId: "f", attachmentIds: [id] })).json();
    const team = async () => (await (await call(a, `/api/customers/conversations/${request.id}/messages`)).json()).messages[0];
    await expect.poll(team).toMatchObject({ attachments: [{ state: "ready", transcript: "It rings twice" }] });
    expect((await thread(cleo, request.id)).messages[0]!.attachments).toMatchObject([{ state: "ready", transcript: null }]);

    // Deleting it leaves no trace, not even in what reconnecting clients are told.
    expect((await call(a, `/api/customers/files/${id}`, undefined, "DELETE")).status).toBe(200);
    expect((await team()).attachments).toEqual([]);
    expect((await team()).version).toBeGreaterThan(1);
    expect(frames.at(-1)).toMatchObject({ event: { type: "support.message", message: { attachments: [] } } });
    expect((await call(cleo, `/api/support/files/${id}`)).status).toBe(404);
    expect(await (await call(a, "/api/events?after=0")).text()).not.toContain("rings twice");
    expect((await call(a, `/api/customers/files/${id}`, undefined, "DELETE")).status).toBe(404);
  });

  it("only lets those who may answer delete a customer's file, and others not even see it", async () => {
    const { app, a, call, cleo } = await world();
    const id = await idOf(await send(app, "/api/support/files", cleo));
    await call(cleo, "/api/support/requests", { body: "", clientId: "f", attachmentIds: [id] });
    const statuses = async (support: string) => {
      const { key } = await (await call(a, "/api/agents", { name: `bot-${support}`, access: { support, email: false } })).json();
      const as = (path: string, method: string) => app.request(path, { method, headers: { authorization: `Bearer ${key}` } });
      return [(await as(`/api/files/${id}`, "GET")).status, (await as(`/api/customers/files/${id}`, "DELETE")).status];
    };
    expect(await statuses("none")).toEqual([404, 403]);
    expect(await statuses("draft")).toEqual([200, 403]);
    expect(await statuses("answer")).toEqual([200, 200]);
  });

  it("brings a request to everyone on the team, with a notification", async () => {
    const { a, b, cleo, ask, snapshot, notified } = await world();
    const { request, messages } = await ask(cleo, "Calls are dropping\nSince this morning");
    expect(request).toMatchObject({ subject: "Calls are dropping", status: "open", waiting: true });
    expect(messages).toMatchObject([{ mine: true, author: "Cleo" }]);
    for (const who of [a, b]) {
      const s = await snapshot(who);
      expect(s.conversations).toMatchObject([{ id: request.id, waiting: true }]);
      expect(s.inbox.items).toMatchObject([
        { state: "unread", cause: { kind: "support", conversationId: request.id, title: "Cleo, Clinic" } },
      ]);
    }
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ notification: { title: "Cleo, Clinic", url: `/#/support/${request.id}` } });
    expect(notified[0]!.to).toHaveLength(2);
  });

  it("shows and emails an answer to the customer, once", async () => {
    const { a, b, cleo, ask, answer, thread, mail, snapshot } = await world();
    const { request } = await ask(cleo, "Help");
    expect((await answer(a, request.id, "On it", "reply", "same")).status).toBe(201);
    expect((await answer(a, request.id, "On it", "reply", "same")).status).toBe(200);
    expect(await thread(cleo, request.id)).toMatchObject({
      request: { waiting: false, preview: "On it" },
      messages: [{ mine: true }, { mine: false, author: "alice", body: "On it" }],
    });
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ to: "cleo@clinic.test", fromName: "Acme support", subject: "Re: Help" });
    expect(mail[0]!.text).toContain(`http://kaisha.test/support/#/r/${request.id}`);
    // Dealt with for whoever answered; the other person can still see it came in.
    expect((await snapshot(a)).inbox.items).toEqual([]);
    expect((await snapshot(b)).inbox.items).toHaveLength(1);
  });

  it("never lets a note reach the customer", async () => {
    const { a, b, call, cleo, ask, answer, thread, mail, notified, snapshot } = await world();
    const { request } = await ask(cleo, "Help");
    const before = await thread(cleo, request.id);
    notified.length = 0;
    expect((await answer(a, request.id, "SECRET plan", "note")).status).toBe(201);
    expect(await thread(cleo, request.id)).toEqual(before);
    expect(await (await call(cleo, "/api/support/requests")).text()).not.toContain("SECRET");
    expect(mail).toEqual([]);
    // The rest of the team is told, and sees it in place.
    expect(notified).toMatchObject([{ notification: { title: "alice left a note on Cleo's request" } }]);
    expect(notified[0]!.to).toHaveLength(1);
    expect((await snapshot(b)).inbox.items).toMatchObject([{ cause: { preview: "SECRET plan" } }]);
    const { messages } = await (await call(b, `/api/customers/conversations/${request.id}/messages`)).json();
    expect(messages.map((m: SupportMessage) => m.kind)).toEqual(["customer", "note"]);
  });

  it("keeps customers out of everything that belongs to the team", async () => {
    const { a, app, call, cleo, ask, contact } = await world();
    const { request } = await ask(cleo, "Help");
    // The same session, also under the team's cookie name.
    const cookies = [cleo, cleo.replace("kaisha_support", "kaisha_session")];
    const paths = app.routes.filter((r) => r.method !== "ALL" && !/^\/api\/(auth|support|health|docs)/.test(r.path));
    expect(paths.length).toBeGreaterThan(25);
    for (const cookie of cookies) {
      for (const { method, path } of paths) {
        const url = path.replace(":id", path.includes("contacts") ? contact.id : request.id).replace(/:\w+/g, "x");
        const res = await call(cookie, url, method === "GET" ? undefined : {}, method);
        expect([method, path, res.status]).toEqual([method, path, 401]);
      }
    }
    // And a teammate's session is not a customer's.
    expect((await call(a, "/api/support/requests")).status).toBe(401);
    expect((await call(a.replace("kaisha_session", "kaisha_support"), "/api/support/requests")).status).toBe(401);
  });

  it("shows customers only their own requests, even within a company", async () => {
    const { call, cleo, ask, add, enter } = await world();
    const { request } = await ask(cleo, "Private to Cleo");
    await add("clinic", "Sam", "sam@clinic.test");
    const sam = await enter("sam@clinic.test");
    expect(((await (await call(sam, "/api/support/requests")).json()) as SupportHome).requests).toEqual([]);
    expect((await call(sam, `/api/support/requests/${request.id}`)).status).toBe(404);
    const post = await call(sam, `/api/support/requests/${request.id}/messages`, { body: "hi", clientId: "x" });
    expect(post.status).toBe(404);
  });

  it("closes for everyone, and reopens when the customer writes again", async () => {
    const { a, b, call, cleo, ask, snapshot, thread } = await world();
    const { request } = await ask(cleo, "Help");
    await call(a, `/api/customers/conversations/${request.id}`, { status: "closed" }, "PATCH");
    expect((await snapshot(b)).inbox.items).toEqual([]);
    expect((await thread(cleo, request.id)).request.status).toBe("closed");
    await call(cleo, `/api/support/requests/${request.id}/messages`, { body: "Still broken", clientId: "again" });
    expect((await snapshot(b)).conversations).toMatchObject([{ status: "open", waiting: true, preview: "Still broken" }]);
    expect((await snapshot(b)).inbox.items).toMatchObject([{ state: "unread" }]);
  });

  it("doesn't repeat a retried request or message", async () => {
    const { a, call, cleo, ask, snapshot, notified } = await world();
    const first = await ask(cleo, "Help", "same");
    expect((await ask(cleo, "Help", "same")).request.id).toBe(first.request.id);
    const more = () => call(cleo, `/api/support/requests/${first.request.id}/messages`, { body: "More", clientId: "m" });
    await more();
    expect(((await (await more()).json()) as SupportThread).messages).toHaveLength(2);
    expect((await snapshot(a)).conversations).toHaveLength(1);
    expect(notified).toHaveLength(2);
  });

  it("only emails links to customers, without saying who is one", async () => {
    const { call, linkFor, mail } = await world();
    expect(await linkFor("stranger@x.test")).toBeUndefined();
    const token = await linkFor("CLEO@clinic.test");
    expect((await call("", "/api/support/verify", { token })).status).toBe(200);
    expect((await call("", "/api/support/verify", { token })).status).toBe(400);
    mail.length = 0;
    for (let i = 0; i < 10; i++) await linkFor("cleo@clinic.test");
    expect(mail).toHaveLength(5);
  });

  it("doesn't mix up the two kinds of sign-in link", async () => {
    const { call, linkFor } = await world();
    expect((await call("", "/api/auth/verify", { token: await linkFor("cleo@clinic.test") })).status).toBe(400);
  });

  it("ends access when it's turned off or the address changes", async () => {
    const { a, call, cleo, contact, enter, linkFor } = await world();
    const patch = (body: unknown) => call(a, `/api/customers/contacts/${contact.id}`, body, "PATCH");
    const works = async (who: string) => (await call(who, "/api/support/requests")).status;
    expect(await works(cleo)).toBe(200);
    await patch({ name: "Cleopatra" });
    expect(await works(cleo)).toBe(200);
    await patch({ email: "new@clinic.test" });
    expect(await works(cleo)).toBe(401);
    const again = await enter("new@clinic.test");
    const unused = await linkFor("new@clinic.test");
    await patch({ canSignIn: false });
    expect(await works(again)).toBe(401);
    expect((await call("", "/api/support/verify", { token: unused })).status).toBe(400);
    expect(await linkFor("new@clinic.test")).toBeUndefined();
    expect((await call(a, `/api/customers/contacts/${contact.id}/invite`, {})).status).toBe(400);
  });

  it("adds people to a company that's already there, and refuses a used address", async () => {
    const { a, call, add, snapshot, company } = await world();
    expect((await add("CLINIC", "Sam", "sam@clinic.test")).company.id).toBe(company.id);
    const res = await call(a, "/api/customers", { company: "Other", name: "X", email: "Sam@clinic.test" });
    expect(res.status).toBe(409);
    const s = await snapshot(a);
    expect([s.companies.length, s.contacts.length]).toEqual([1, 2]);
    await add("Other", "Kim", "kim@other.test");
    expect((await call(a, `/api/customers/companies/${company.id}`, { name: "other" }, "PATCH")).status).toBe(409);
  });

  it("invites only when asked, with a link to the support page", async () => {
    const { a, call, contact, mail } = await world();
    expect(mail).toEqual([]);
    await call(a, `/api/customers/contacts/${contact.id}/invite`, {});
    expect(mail).toMatchObject([{ to: "cleo@clinic.test", fromName: "Acme support" }]);
    expect(mail[0]!.text).toContain("http://kaisha.test/support/");
  });

  it("asks people to send a draft, which the customer never sees until then", async () => {
    const { a, b, call, cleo, ask, answer, thread, mail, notified, snapshot } = await world();
    const { request } = await ask(cleo, "Help");
    const before = await thread(cleo, request.id);
    const helper = (await (await call(a, "/api/agents", { name: "helper", access: { support: "draft", email: false } })).json()) as {
      key: string;
      agent: { user: { id: string } };
    };
    notified.length = 0;
    const put = (body: string) => call(b, `/api/customers/conversations/${request.id}/draft`, { body }, "PUT");
    await put("DRAFT one");
    expect(await thread(cleo, request.id)).toEqual(before);
    expect(await (await call(cleo, "/api/support/requests")).text()).not.toContain("DRAFT");
    expect(mail).toEqual([]);
    // Only people can send it, so the agent isn't asked.
    expect(notified).toMatchObject([{ notification: { title: "Send bob's reply to Cleo?", body: "DRAFT one" } }]);
    expect(notified[0]!.to).toHaveLength(1);
    expect(notified[0]!.to).not.toContain(helper.agent.user.id);
    expect((await snapshot(a)).inbox.items).toMatchObject([{ state: "unread", cause: { title: "Send bob's reply to Cleo?" } }]);

    const send = (who: string) =>
      call(who, `/api/customers/conversations/${request.id}/messages`, { kind: "reply", body: "Better words", clientId: "s", fromDraft: true });
    const { message } = await (await send(a)).json();
    const s = await snapshot(a);
    expect(message.draftedBy).toBe(s.users.find((u) => u.name === "bob")!.id);
    expect(s.conversations).toMatchObject([{ draft: null, waiting: false }]);
    expect((await thread(cleo, request.id)).messages.map((m) => [m.author, m.body])).toEqual([["Cleo", "Help"], ["alice", "Better words"]]);
    // Settled for everyone, and pressing Send twice answers once.
    expect((await snapshot(b)).inbox.items).toEqual([]);
    expect((await send(b)).status).toBe(409);
    expect((await send(a)).status).toBe(200);
    expect(mail).toHaveLength(1);
    // An ordinary answer needs no draft.
    expect((await answer(b, request.id, "One more thing")).status).toBe(201);
  });

  it("drops a draft that's discarded, answered around or closed, but not when the customer writes", async () => {
    const { a, call, cleo, ask, answer, snapshot } = await world();
    const { request } = await ask(cleo, "Help");
    const at = `/api/customers/conversations/${request.id}`;
    const draft = async () => (await snapshot(a)).conversations[0]!.draft?.body ?? null;
    const put = async () => expect((await call(a, `${at}/draft`, { body: "Draft" }, "PUT")).status).toBe(200);
    await put();
    await call(cleo, `/api/support/requests/${request.id}/messages`, { body: "Hello?", clientId: "h" });
    expect(await draft()).toBe("Draft");
    await call(a, `${at}/draft`, undefined, "DELETE");
    expect(await draft()).toBeNull();
    await put();
    await answer(a, request.id, "Written by hand");
    expect(await draft()).toBeNull();
    await put();
    await call(a, at, { status: "closed" }, "PATCH");
    expect(await draft()).toBeNull();
    expect((await call(a, `${at}/draft`, { body: "Late" }, "PUT")).status).toBe(400);
  });
});
