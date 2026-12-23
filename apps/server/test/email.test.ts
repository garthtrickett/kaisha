import type { MailMessage, MailThread, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { parseMailboxes } from "../src/email";
import { needsAttention, previewOf, stateAfterGmail, textFromHtml, type IncomingMail } from "../src/email/rules";
import { addMail, applyFlags, cursorOf, markSaved, startCopy, unsavedMail } from "../src/email/store";
import { setup } from "./helpers";

const incoming = (uid: number, over: Partial<IncomingMail> = {}): IncomingMail => ({
  uid,
  threadId: `t${uid}`,
  messageId: `<${uid}@x.test>`,
  references: "",
  from: { name: "Jo", address: "jo@x.test" },
  to: [{ name: "", address: "me@mail.test" }],
  cc: [],
  replyTo: [],
  subject: `Subject ${uid}`,
  text: `Text ${uid}`,
  html: null,
  attachments: [],
  at: Date.now() - 1000 + uid,
  outgoing: false,
  seen: false,
  inInbox: true,
  primary: true,
  ...over,
});

async function mailbox() {
  const t = setup();
  const [a, b] = [await t.login("alice"), await t.login("bob")];
  const snapshot = async (who: string): Promise<Snapshot> => (await t.call(who, "/api/snapshot")).json();
  const me = (await snapshot(a)).me.id;
  startCopy(t.db, me, "1");
  const add = (...mail: IncomingMail[]) => addMail(t.db, t.live, me, mail, Math.max(...mail.map((m) => m.uid)));
  const flags = (uids: number[], ...latest: { uid: number; seen: boolean; inInbox: boolean }[]) =>
    applyFlags(t.db, t.live, me, uids, latest);
  const inbox = async (who = a) => (await snapshot(who)).inbox.items;
  const threads = async (who = a): Promise<MailThread[]> => (await (await t.call(who, "/api/mail/threads")).json()).threads;
  const thread = async (id: string, who = a): Promise<MailMessage[]> =>
    (await (await t.call(who, `/api/mail/threads/${id}`)).json()).messages;
  return { ...t, a, b, me, add, flags, inbox, threads, thread };
}

describe("email in the inbox", () => {
  it("brings in unread mail from people, as one item per conversation", async () => {
    const { add, inbox, threads } = await mailbox();
    add(
      incoming(1),
      incoming(2, { threadId: "t1", text: "Any news?" }),
      incoming(3, { primary: false }),
      incoming(4, { seen: true }),
      incoming(5, { outgoing: true }),
    );
    expect(await inbox()).toMatchObject([
      { state: "unread", cause: { kind: "email", mailThreadId: "t1", from: "Jo", preview: "Any news?" } },
    ]);
    expect(await threads()).toHaveLength(4); // the rest is still in the email list
  });

  it("follows reading, archiving and deleting done in Gmail", async () => {
    const { add, flags, inbox, threads } = await mailbox();
    add(incoming(1), incoming(2), incoming(3));
    flags([1, 2, 3], { uid: 1, seen: true, inInbox: true }, { uid: 2, seen: false, inInbox: false });
    expect(await inbox()).toMatchObject([{ state: "read", cause: { mailThreadId: "t1" } }]);
    expect((await threads()).map((t) => t.id)).toEqual(["t2", "t1"]);
  });

  it("remembers what was read here while Gmail still has it unread", async () => {
    const { a, add, call, flags, thread } = await mailbox();
    add(incoming(1));
    await call(a, "/api/mail/threads/t1/read", {});
    flags([1], { uid: 1, seen: false, inInbox: true });
    expect(await thread("t1")).toMatchObject([{ seen: true }]);
  });

  it("reopens a finished conversation when someone answers", async () => {
    const { a, add, call, inbox } = await mailbox();
    add(incoming(1));
    const [item] = await inbox();
    await call(a, `/api/inbox/${item!.id}`, { state: "done", at: item!.at }, "PATCH");
    expect(await inbox()).toEqual([]);
    add(incoming(2, { threadId: "t1" }));
    expect(await inbox()).toMatchObject([{ id: item!.id, state: "unread" }]);
  });

  it("copies each message once and remembers how far it got", async () => {
    const { add, db, me, threads, inbox } = await mailbox();
    add(incoming(7));
    add(incoming(7));
    expect(await threads()).toMatchObject([{ count: 1 }]);
    expect(await inbox()).toMatchObject([{ version: 1 }]);
    expect(cursorOf(db, me)).toEqual({ uidValidity: "1", lastUid: 7 });
  });
});

describe("passing changes on to Gmail", () => {
  async function withItem() {
    const t = await mailbox();
    t.add(incoming(1), incoming(2, { threadId: "t1", outgoing: true, seen: true }), incoming(3, { threadId: "t1" }));
    const mark = async (state: string) => {
      const [item] = (await t.inbox()).concat(done);
      const res = await t.call(t.a, `/api/inbox/${item!.id}`, { state, at: item!.at }, "PATCH");
      done = [(await res.json()).item];
    };
    let done: Snapshot["inbox"]["items"] = [];
    const unsaved = () => unsavedMail(t.db, t.me);
    const save = () => unsaved().forEach((u) => markSaved(t.db, t.me, u));
    return { ...t, mark, unsaved, save };
  }

  it("archives and reads a finished conversation, and undoes both", async () => {
    const { mark, unsaved, save, flags } = await withItem();
    await mark("done");
    expect(unsaved()).toEqual([
      { change: "seen", on: true, uids: [1, 3] },
      { change: "inbox", on: false, uids: [1, 2, 3] },
    ]);
    save();
    expect(unsaved()).toEqual([]);
    await mark("unread");
    expect(unsaved()).toEqual([
      { change: "inbox", on: true, uids: [3] },
      { change: "seen", on: false, uids: [3] },
    ]);
    flags([1], { uid: 1, seen: true, inInbox: false });
    expect(unsaved()).toHaveLength(2);
  });

  it("doesn't let Gmail's older answer undo what was just done here", async () => {
    const { mark, unsaved, flags, inbox, thread } = await withItem();
    await mark("read");
    const old = [1, 2, 3].map((uid) => ({ uid, seen: false, inInbox: true }));
    flags([1, 3], ...old);
    expect((await thread("t1")).map((m) => m.seen)).toEqual([true, true, true]);
    expect(await inbox()).toMatchObject([{ state: "read" }]);
    expect(unsaved()).toEqual([{ change: "seen", on: true, uids: [1, 3] }]);
  });

  it("keeps a change made while an earlier one was being saved", async () => {
    const { mark, unsaved, db, me } = await withItem();
    await mark("read");
    const inFlight = unsaved();
    await mark("unread");
    inFlight.forEach((u) => markSaved(db, me, u));
    expect(unsaved()).toEqual([{ change: "seen", on: false, uids: [3] }]);
  });

  it("shows mail as unread again when it's marked so in Gmail", async () => {
    const { mark, save, flags, threads } = await withItem();
    await mark("read");
    save();
    flags([3], { uid: 3, seen: false, inInbox: true });
    expect(await threads()).toMatchObject([{ unread: true }]);
  });
});

describe("reading email", () => {
  it("is private to the mailbox's owner", async () => {
    const { a, b, add, call, thread, threads, inbox, recorded, me } = await mailbox();
    add(incoming(1, { text: "secret plans", attachments: [{ name: "a.pdf", type: "application/pdf", size: 1 }] }));
    const [mail] = await thread("t1");
    expect(await threads(b)).toEqual([]);
    expect(await inbox(b)).toEqual([]);
    expect((await call(b, "/api/mail/threads/t1")).status).toBe(404);
    expect((await call(b, `/api/mail/messages/${mail!.id}/attachments/0`)).status).toBe(404);
    expect((await (await call(b, "/api/search?q=secret")).json()).mail).toEqual([]);
    expect((await (await call(a, "/api/search?q=secret")).json()).mail).toHaveLength(1);
    const about = recorded.filter((r) => r.frame.type === "event" && /mail|inbox/.test(r.frame.event.type));
    expect(about.map((r) => r.audience)).toEqual([[me], [me]]);
  });

  it("keeps HTML intact, and shows pictures but only downloads other attachments", async () => {
    const { a, add, call, thread } = await mailbox();
    add(incoming(1, { html: "<p>Héllo</p>" }));
    const [mail] = await thread("t1");
    expect(mail!.html).toBe("<p>Héllo</p>");
    const res = await call(a, `/api/mail/messages/${mail!.id}/attachments/0`);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; .*1-0\.html$/);
    const picture = await call(a, `/api/mail/messages/${mail!.id}/attachments/1`);
    expect(picture.headers.get("content-type")).toBe("image/png");
    expect(picture.headers.get("content-disposition")).toMatch(/^inline/);
  });

  it("pages through conversations", async () => {
    const { a, add, call, threads } = await mailbox();
    add(...Array.from({ length: 60 }, (_, i) => incoming(i + 1)));
    const first = await threads();
    expect(first).toHaveLength(50);
    const rest = await (await call(a, `/api/mail/threads?before=${first[49]!.at}`)).json();
    expect(rest).toMatchObject({ hasMore: false });
    expect(rest.threads).toHaveLength(10);
  });
});

describe("sending email", () => {
  const draft = { clientId: "s1", to: ["jo@x.test"], subject: "Re: Hi", body: "Sure" };

  it("answers in the same conversation, under the user's usual name", async () => {
    const { a, add, call, thread, emails } = await mailbox();
    add(
      incoming(1, { references: "<0@x.test>" }),
      incoming(2, { outgoing: true, from: { name: "Alice A", address: "me@mail.test" } }),
    );
    const [mail] = await thread("t1");
    expect((await call(a, "/api/mail/send", { ...draft, replyToId: mail!.id })).status).toBe(200);
    expect(emails).toEqual([
      {
        from: { name: "Alice A", address: "me@mail.test" },
        to: ["jo@x.test"],
        cc: [],
        subject: "Re: Hi",
        text: "Sure",
        inReplyTo: "<1@x.test>",
        references: "<0@x.test> <1@x.test>",
      },
    ]);
  });

  it("never sends the same email twice", async () => {
    const { a, call, emails, sending } = await mailbox();
    await call(a, "/api/mail/send", draft);
    expect((await call(a, "/api/mail/send", draft)).status).toBe(200);
    expect(emails).toHaveLength(1);

    sending.result = { status: "unknown" };
    expect((await call(a, "/api/mail/send", { ...draft, clientId: "s2" })).status).toBe(409);
    expect((await call(a, "/api/mail/send", { ...draft, clientId: "s2" })).status).toBe(409);
    expect(emails).toHaveLength(2);
  });

  it("can be tried again after Gmail refuses", async () => {
    const { a, call, emails, sending } = await mailbox();
    sending.result = { status: "refused", reason: "No such address" };
    const res = await call(a, "/api/mail/send", draft);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("No such address");
    sending.result = { status: "sent" };
    expect((await call(a, "/api/mail/send", draft)).status).toBe(200);
    expect(emails).toHaveLength(2);
  });

  it("rejects bad recipients and header injection", async () => {
    const { a, b, add, call, thread, emails } = await mailbox();
    expect((await call(a, "/api/mail/send", { ...draft, to: ["jo"] })).status).toBe(400);
    expect((await call(a, "/api/mail/send", { ...draft, to: [] })).status).toBe(400);
    expect((await call(a, "/api/mail/send", { ...draft, subject: "Hi\r\nBcc: all@x.test" })).status).toBe(400);
    add(incoming(1));
    const [mail] = await thread("t1");
    expect((await call(b, "/api/mail/send", { ...draft, replyToId: mail!.id })).status).toBe(404); // someone else's
    expect(emails).toEqual([]);
  });
});

describe("email rules", () => {
  it("leaves old mail out of the inbox", () => {
    const month = 30 * 24 * 60 * 60_000;
    expect(needsAttention(incoming(1, { at: 0 }), month)).toBe(false);
    expect(needsAttention(incoming(1, { at: month - 1 }), month)).toBe(true);
  });

  it("only reacts to changes in Gmail, not to how things already were", () => {
    const f = (seen: boolean, inInbox: boolean) => [{ uid: 1, seen, inInbox }];
    expect(stateAfterGmail("unread", f(true, true), f(true, true))).toBe("unread"); // marked unread in Kaisha
    expect(stateAfterGmail("unread", f(false, false), f(false, false))).toBe("unread");
    expect(stateAfterGmail("read", f(true, true), f(true, false))).toBe("done");
  });

  it("gets readable text out of HTML", () => {
    const html = `<HEAD><title>x</title></HEAD><style>p{}</style><!-- <b>no</b> --><p>Tom &amp; Jo&#39;s</p><script>bad()</script>1 < 2<br>end`;
    expect(textFromHtml(html)).toBe("Tom & Jo's\n1 < 2\nend");
  });

  it("stays fast on hostile HTML", () => {
    const started = performance.now();
    for (const piece of ["<", "<style", "<style>", "<!--", "<a ", "&#", "</"]) textFromHtml(piece.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("previews what was written, not what was quoted", () => {
    expect(previewOf("Sounds good\n\nOn Mon, 1 Jan 2026, Jo <jo@x.test> wrote:\n> hi")).toBe("Sounds good");
    expect(previewOf("> only a quote")).toBe("> only a quote");
  });

  it("reads mailbox settings", () => {
    expect(parseMailboxes(undefined)).toEqual([]);
    expect(parseMailboxes("Jo@x.test:ab cd, b@x.test:p")).toEqual([
      { address: "jo@x.test", password: "abcd" },
      { address: "b@x.test", password: "p" },
    ]);
    expect(() => parseMailboxes("nonsense")).toThrow();
  });
});
