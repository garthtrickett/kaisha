import type { Issue } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { setup } from "./helpers";

async function team() {
  const t = setup();
  const [a, b] = [await t.login("alice"), await t.login("bob")];
  const snap = await (await t.call(a, "/api/snapshot")).json();
  const idOf = (name: string): string => snap.users.find((u: { name: string }) => u.name === name).id;
  const create = async (body: unknown, who = a): Promise<Issue> =>
    (await (await t.call(who, "/api/issues", body)).json()).issue;
  const patch = (id: string, body: unknown, who = a) => t.call(who, `/api/issues/${id}`, body, "PATCH");
  return { ...t, a, b, idOf, create, patch };
}

describe("issues", () => {
  it("numbers issues in order and fills in defaults", async () => {
    const { create, call, b, frames } = await team();
    const first = await create({ title: " Fix login " });
    expect(first).toMatchObject({ number: 1, title: "Fix login", status: "todo", priority: "none", labels: [] });
    expect(frames.at(-1)).toMatchObject({ event: { type: "issue.created" } });
    expect((await create({ title: "Second" })).number).toBe(2);
    const snap = await (await call(b, "/api/snapshot")).json();
    expect(snap.issues.map((i: Issue) => i.number)).toEqual([1, 2]);
    expect(snap.channels).toHaveLength(1); // issue discussions aren't channels in the sidebar
  });

  it("changes only the fields given and bumps the version", async () => {
    const { create, patch } = await team();
    const issue = await create({ title: "T", labels: ["Bug", "bug"] });
    expect(issue.labels).toEqual(["bug"]);
    const updated = (await (await patch(issue.id, { status: "in_progress" })).json()).issue;
    expect(updated).toMatchObject({ title: "T", labels: ["bug"], status: "in_progress", version: 2 });
  });

  it("rejects bad input", async () => {
    const { call, create, patch, a } = await team();
    expect((await call(a, "/api/issues", { title: "  " })).status).toBe(400);
    expect((await call(a, "/api/issues", { title: "x", assigneeId: "ghost" })).status).toBe(400);
    const issue = await create({ title: "T" });
    expect((await patch(issue.id, { status: "nope" })).status).toBe(400);
    expect((await patch("ghost", { status: "done" })).status).toBe(404);
  });

  it("tells the new assignee, but not people assigning themselves", async () => {
    const { create, patch, notified, idOf } = await team();
    const issue = await create({ title: "T", assigneeId: idOf("alice") });
    expect(notified).toEqual([]);
    await patch(issue.id, { assigneeId: idOf("bob") });
    await patch(issue.id, { priority: "high" });
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ to: [idOf("bob")], notification: { url: "/#/i/1" } });
  });

  it("takes comments and tells the creator and assignee", async () => {
    const { create, patch, send, call, login, notified, idOf, a } = await team();
    const issue = await create({ title: "T" });
    await patch(issue.id, { assigneeId: idOf("bob") });
    const carol = await login("carol");
    notified.length = 0;
    expect((await send(carol, issue.channelId, "on it")).status).toBe(201);
    expect([...notified[0]!.to].sort()).toEqual([idOf("alice"), idOf("bob")].sort());
    expect(notified[0]!.notification.title).toBe("carol on KAI-1");
    const page = await (await call(a, `/api/channels/${issue.channelId}/messages`)).json();
    expect(page.messages).toHaveLength(1);
  });
});
