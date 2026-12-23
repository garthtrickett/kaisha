import type { InboxItem, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { setup } from "./helpers";

async function team() {
  const t = setup();
  const [a, b] = [await t.login("alice"), await t.login("bob")];
  const snapshot = async (who: string): Promise<Snapshot> => (await t.call(who, "/api/snapshot")).json();
  const inbox = async (who: string) => (await snapshot(who)).inbox.items;
  const { users } = await snapshot(a);
  const idOf = (name: string) => users.find((u) => u.name === name)!.id;
  const post = async (who: string, channelId: string, body: string, parentId?: string): Promise<string> =>
    (await (await t.send(who, channelId, body, parentId)).json()).message.id;
  const mark = async (who: string, item: InboxItem, state: string, at = item.at) => {
    const res = await t.call(who, `/api/inbox/${item.id}`, { state, at }, "PATCH");
    return { status: res.status, item: (await res.json()).item as InboxItem };
  };
  const dm = async () => (await (await t.call(a, "/api/dms", { userId: idOf("bob") })).json()).channel.id as string;
  return { ...t, a, b, snapshot, inbox, idOf, post, mark, dm, general: await t.general(a) };
}

describe("inbox", () => {
  it("collects mentions, but not ordinary channel messages or your own", async () => {
    const { a, b, general, post, inbox, snapshot, idOf } = await team();
    await post(a, general, "morning all");
    const id = await post(a, general, "@bob and @alice, look");
    expect(await inbox(b)).toMatchObject([
      { state: "unread", actorId: idOf("alice"), channelId: general, cause: { reason: "mention", messageId: id } },
    ]);
    expect((await snapshot(b)).inbox.messages.map((m) => m.id)).toEqual([id]);
    expect(await inbox(a)).toEqual([]);
  });

  it("keeps a direct conversation as one item that moves up", async () => {
    const { a, b, post, inbox, dm } = await team();
    const channelId = await dm();
    await post(a, channelId, "hi");
    const [first] = await inbox(b);
    const latest = await post(a, channelId, "you there?");
    const items = await inbox(b);
    expect(items).toMatchObject([{ id: first!.id, version: 2, cause: { reason: "dm", messageId: latest } }]);
    expect(items[0]!.at).toBeGreaterThan(first!.at);
  });

  it("turns a mention into its thread when people reply", async () => {
    const { a, b, general, post, inbox } = await team();
    const root = await post(a, general, "@bob thoughts?");
    await post(b, general, "yes", root);
    await post(a, general, "great", root);
    expect(await inbox(b)).toMatchObject([{ threadId: root, cause: { reason: "reply" } }]);
    expect(await inbox(a)).toMatchObject([{ threadId: root, cause: { reason: "reply" } }]);
  });

  it("keeps an issue's assignment and comments as one item", async () => {
    const { a, b, call, post, inbox, idOf } = await team();
    const { issue } = await (await call(a, "/api/issues", { title: "T", assigneeId: idOf("bob") })).json();
    expect(await inbox(b)).toMatchObject([{ channelId: issue.channelId, cause: { kind: "assigned" } }]);
    await post(a, issue.channelId, "any news?");
    expect(await inbox(b)).toMatchObject([{ cause: { reason: "comment" } }]);
    await call(b, `/api/issues/${issue.id}`, { assigneeId: idOf("bob") }, "PATCH");
    expect(await inbox(a)).toEqual([]); // nobody was newly assigned
  });

  it("drops done items until something new happens", async () => {
    const { a, b, post, inbox, mark, dm } = await team();
    const channelId = await dm();
    await post(a, channelId, "hi");
    const [item] = await inbox(b);
    expect((await mark(b, item!, "done")).item).toMatchObject({ state: "done", version: 2 });
    expect(await inbox(b)).toEqual([]);
    await post(a, channelId, "one more thing");
    expect(await inbox(b)).toMatchObject([{ id: item!.id, state: "unread" }]);
  });

  it("doesn't mark activity the user hasn't seen", async () => {
    const { a, b, post, inbox, mark, dm } = await team();
    const channelId = await dm();
    await post(a, channelId, "hi");
    const [seen] = await inbox(b);
    await post(a, channelId, "wait, urgent"); // arrives just before bob's click does
    expect((await mark(b, seen!, "done")).item).toMatchObject({ state: "unread" });
    expect(await inbox(b)).toHaveLength(1);
  });

  it("is private to its owner", async () => {
    const { a, b, general, post, inbox, mark, recorded, idOf } = await team();
    await post(a, general, "@bob hi");
    const [item] = await inbox(b);
    expect((await mark(a, item!, "done")).status).toBe(404);
    await mark(b, item!, "read");
    const mine = recorded.filter((r) => r.frame.type === "event" && r.frame.event.type === "inbox.updated");
    expect(mine.map((r) => r.audience)).toEqual([[idOf("bob")], [idOf("bob")]]);
  });

  it("doesn't deliver a retried message twice", async () => {
    const { a, b, general, call, inbox } = await team();
    const body = { body: "@bob hi", clientId: "same" };
    await call(a, `/api/channels/${general}/messages`, body);
    await call(a, `/api/channels/${general}/messages`, body);
    expect(await inbox(b)).toMatchObject([{ version: 1 }]);
  });

  it("tells people once that an issue's description names them", async () => {
    const { a, b, call, inbox, idOf, notified, mark } = await team();
    const describe = (id: string, description: string, who = a) => call(who, `/api/issues/${id}`, { description }, "PATCH");
    const { issue } = await (await call(a, "/api/issues", { title: "T", description: "By @alice\n\n```\n@bob\n```\n- [ ] **@bob** checks `x`" })).json();
    expect(await inbox(b)).toMatchObject([{ channelId: issue.channelId, actorId: idOf("alice"), cause: { kind: "named" } }]);
    expect(await inbox(a)).toEqual([]);
    expect(notified).toEqual([{ to: [idOf("bob")], notification: { title: "alice mentioned you in KAI-1", body: "**@bob** checks `x`", url: "/#/i/1", tag: issue.id } }]);
    await mark(b, (await inbox(b))[0]!, "done");
    await describe(issue.id, "@bob does it");
    await describe(issue.id, "@bob and @alice do it", b);
    expect(await inbox(b)).toEqual([]);
    expect(await inbox(a)).toMatchObject([{ actorId: idOf("bob"), cause: { kind: "named" } }]);
    expect(notified.length).toBe(2);
  });

  it("says who is assigned and named only that they're assigned", async () => {
    const { a, b, call, inbox, idOf, notified } = await team();
    await call(a, "/api/issues", { title: "T", description: "For @bob", assigneeId: idOf("bob") });
    expect(await inbox(b)).toMatchObject([{ cause: { kind: "assigned" } }]);
    expect(notified.map((n) => n.notification.title)).toEqual(["alice assigned you KAI-1"]);
  });
});
