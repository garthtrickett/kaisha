import type { AgentAccess, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import type { Alarm } from "../src/alerts";
import { noTools, setup } from "./helpers";

async function world(access?: AgentAccess, alarm?: Alarm) {
  const t = setup({ media: noTools, alarm });
  const alice = await t.login("alice");
  const { key } = await (await t.call(alice, "/api/agents", { name: "helper", access })).json();
  const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${key}` }) =>
    t.app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
  const rpc = async (method: string, params: unknown) => {
    const text = await (await post({ jsonrpc: "2.0", id: 1, method, params })).text();
    return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
  };
  /** What the tool says, with "ERROR: " in front if it refuses. */
  const use = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const { content, isError } = await rpc("tools/call", { name, arguments: args });
    return (isError ? "ERROR: " : "") + content[0].text;
  };
  const snapshot = async (): Promise<Snapshot> => (await t.call(alice, "/api/snapshot")).json();
  return { ...t, alice, post, rpc, use, snapshot, channel: await t.general(alice) };
}

describe("MCP", () => {
  it("greets an agent as itself and lists its tools", async () => {
    const { rpc } = await world();
    const hello = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(hello.instructions).toContain("a teammate there called helper, an agent of alice's");
    const { tools } = await rpc("tools/list", {});
    expect(tools.map((t: { name: string }) => t.name)).toContain("update_issue");
  });

  it("takes only a working key, never a person's session", async () => {
    const { post, alice } = await world();
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    for (const headers of [{}, { cookie: alice }, { authorization: "Bearer kaisha_wrong" }] as Record<string, string>[]) {
      const res = await post(list, headers);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toContain("agent's key");
    }
  });

  it("opens, changes and comments on issues by name", async () => {
    const { use, snapshot } = await world();
    expect(await use("create_issue", { title: "Buy a coat", priority: "high", assignee: "Alice" })).toBe(
      "Opened KAI-1 [todo, high priority, for alice] Buy a coat\nhttp://kaisha.test/#/i/1",
    );
    expect(await use("update_issue", { issue: "kai-1", status: "done", assignee: "nobody", comment: "Went with black" })).toMatch(
      /^Changed KAI-1 \[done, high priority, unassigned\][\s\S]*Comment added\.$/,
    );
    expect((await snapshot()).issues).toMatchObject([{ status: "done", assigneeId: null, title: "Buy a coat" }]);
    expect(await use("get_issue", { issue: "KAI-1" })).toMatch(/Comments:\n\[.*\] helper: Went with black \(id \w+\)$/);
    expect(await use("list_issues")).toBe("None.");
    expect(await use("overview")).toContain("Open issues:\nNone.\n\nFinished issues: 1.");
    expect(await use("list_issues", { status: "finished" })).toContain("Buy a coat");
    const found = await use("search", { query: "black" });
    expect(found).toMatch(/Messages:\nKAI-1 .*Went with black/);
  });

  it("says what to do about a mistake, and changes nothing", async () => {
    const { use, snapshot } = await world();
    await use("create_issue", { title: "One" });
    expect(await use("get_issue", { issue: "KAI-9" })).toMatch(/^ERROR: There's no issue KAI-9/);
    expect(await use("update_issue", { issue: "KAI-1", status: "done", assignee: "zed" })).toBe("ERROR: Nobody here is called zed. The team: alice, helper.");
    expect(await use("update_issue", { issue: "KAI-1" })).toMatch(/^ERROR: Nothing to change/);
    expect(await use("update_issue", { issue: "KAI-1", status: "finished" })).toMatch(/^ERROR: /);
    expect(await use("read_messages", { conversation: "#nope" })).toBe("ERROR: There's no channel #nope. There's #general. For a person, write @name.");
    expect((await snapshot()).issues).toMatchObject([{ status: "todo", version: 1 }]);
  });

  it("sees what needs it, answers there and finishes it", async () => {
    const { use, send, alice, channel } = await world();
    await send(alice, channel, "@helper all good?");
    const [, thread, item] = /alice in #general, thread (\w+): @helper all good\? \(item (\S+)\)/.exec(await use("overview"))!;
    expect(await use("post_message", { conversation: "#general", thread, message: "All good" })).toContain("Posted in #general");
    expect(await use("read_messages", { conversation: "general", thread })).toMatch(/alice: @helper all good\?.*1 reply\)\n.*helper: All good/);
    await send(alice, channel, "@helper sure?", thread);
    expect(await use("finish_item", { item })).toMatch(/^Something newer/);
    const [, newer] = /@helper sure\? \(item (\S+)\)/.exec(await use("overview"))!;
    expect(await use("finish_item", { item: newer })).toBe("Done.");
    expect(await use("overview")).toContain("Needs you:\nNothing.");
  });

  it("drafts replies to customers for a person to send", async () => {
    const { use, rpc, call, alice, mail, snapshot } = await world({ support: "draft", email: false });
    await call(alice, "/api/customers", { company: "Clinic", name: "Cleo", email: "cleo@clinic.test" });
    await call("", "/api/support/link", { email: "cleo@clinic.test" });
    const token = mail.at(-1)!.text.match(/signin\/(\S+)/)![1];
    const cleo = (await call("", "/api/support/verify", { token })).headers.get("set-cookie")!.split(";")[0]!;
    await call(cleo, "/api/support/requests", { body: "Calls drop", clientId: "q" });
    const emailed = mail.length;

    const [, id] = /(\w+) \[waiting for us\] Cleo at Clinic: Calls drop/.exec(await use("list_requests"))!;
    expect(await use("overview")).toContain(`Customer request ${id}`);
    expect(await use("draft_reply", { request: id, reply: "Looking into it" })).toMatch(/^Drafted for Cleo at Clinic\. NOT sent/);
    expect(await use("add_note", { request: id, note: "Same as last week" })).toContain("can't see it");
    expect(await use("read_request", { request: id })).toMatch(
      /CUSTOMER Cleo at Clinic: Calls drop\n.*TEAM NOTE by helper: Same as last week\n\nDraft by helper, not sent:\nLooking into it$/,
    );
    expect((await snapshot()).conversations).toMatchObject([{ waiting: true, draft: { body: "Looking into it" } }]);
    expect(await (await call(cleo, `/api/support/requests/${id}`)).text()).not.toMatch(/Looking into it|last week/);
    expect(mail).toHaveLength(emailed);
    expect(await use("read_request", { request: "nope" })).toMatch(/^ERROR: There's no customer request nope/);
    expect(JSON.stringify(await rpc("tools/list", {}))).toContain("draft_reply");
  });

  it("looks at pictures, but not at those it may not see", async () => {
    const { use, rpc, app, call, alice, login, channel, snapshot } = await world();
    const bob = await login("bob");
    const bobId = (await snapshot()).users.find((u) => u.name === "bob")!.id;
    const { channel: dm } = await (await call(alice, "/api/dms", { userId: bobId })).json();
    const share = async (channelId: string) => {
      const headers = { cookie: bob, "content-type": "image/png" };
      const { attachment } = await (await app.request("/api/files?name=screen.png", { method: "POST", headers, body: "x" })).json();
      await call(bob, `/api/channels/${channelId}/messages`, { body: "Look", clientId: channelId, attachmentIds: [attachment.id] });
      return attachment.id as string;
    };
    const [open, secret] = [await share(channel), await share(dm.id)];
    expect(await use("read_messages", { conversation: "#general" })).toContain(`bob: Look [picture: screen.png, file ${open}]`);
    expect((await rpc("tools/call", { name: "view_picture", arguments: { file: open } })).content).toEqual([
      { type: "image", data: Buffer.from("small").toString("base64"), mimeType: "image/jpeg" },
    ]);
    expect(await use("view_picture", { file: secret })).toBe("ERROR: File not found");
  });

  it("sets alerts, but only for a person whose phone can ring", async () => {
    expect(JSON.stringify(await (await world()).rpc("tools/list", {}))).not.toContain("set_alert");
    const { use, rpc, db, snapshot, channel } = await world(undefined, { email: "alice@home.test", ring: () => {}, waitMs: 0 });
    db.prepare("UPDATE users SET email = 'alice@home.test' WHERE name = 'alice'").run();
    expect(await use("set_alert", { conversation: "#general", on: true })).toBe("Rings for new messages in #general.");
    expect((await snapshot()).alerts).toEqual([channel]);
    expect(JSON.stringify(await rpc("tools/list", {}))).toContain("It rings for: #general.");
    await use("set_alert", { conversation: "#general", on: false });
    expect((await snapshot()).alerts).toEqual([]);
  });

  it("shows no sign of customers without access to them", async () => {
    const { use, rpc } = await world();
    const { tools } = await rpc("tools/list", {});
    expect(tools.map((t: { name: string }) => t.name).filter((n: string) => /request|reply|note/.test(n))).toEqual([]);
    expect(await use("draft_reply", { request: "x", reply: "y" }).catch(() => "refused")).toBe("refused");
  });

  it("writes to a person directly, and can't read anyone else's", async () => {
    const { use, login, call, send, alice, snapshot } = await world();
    const bob = await login("bob");
    expect(await use("read_messages", { conversation: "@alice" })).toBe("Nothing yet.");
    expect((await snapshot()).channels).toHaveLength(1);
    await use("post_message", { conversation: "@alice", message: "psst" });
    expect(await use("read_messages", { conversation: "@alice" })).toContain("helper: psst");

    const bobId = (await snapshot()).users.find((u) => u.name === "bob")!.id;
    const dm = await (await call(alice, "/api/dms", { userId: bobId })).json();
    await send(bob, dm.channel.id, "secret plan");
    expect(await use("read_messages", { conversation: "@bob" })).toBe("Nothing yet.");
    expect(await use("search", { query: "secret" })).toContain("Messages:\nNone.");
  });

  it("names customers to agents that may know them", async () => {
    const add = async (t: Awaited<ReturnType<typeof world>>) => {
      const { company, contact } = await (await t.call(t.alice, "/api/customers", { company: "Acme", name: "Jo", email: "jo@x.test" })).json();
      return { acme: `<company:${company.id}`, jo: `<person:${contact.id}` };
    };
    const t = await world({ support: "draft", email: false });
    const { acme, jo } = await add(t);
    expect(await t.use("list_customers")).toBe(`${acme}|Acme>\n- ${jo}|Jo (Acme)> jo@x.test`);
    await t.use("create_issue", { title: "Call them", description: `Ask ${jo}|Jo (Acme)>` });
    expect((await t.snapshot()).issues[0]!.description).toBe(`Ask ${jo}>`);
    expect(await t.use("get_issue", { issue: "KAI-1" })).toContain(`Ask ${jo}|Jo (Acme)>`);
    await t.use("post_message", { conversation: "#general", message: `${acme}> called about KAI-1` });
    expect(await t.use("find_mentions", { of: `${acme}|Acme>` })).toMatch(/^#general .*\|Acme> called about KAI-1 .*\nDescription of KAI-1 .*Call them$/);
    expect(await t.use("find_mentions", { of: "KAI-1" })).toMatch(/^#general .*called about KAI-1/);

    const blind = await world();
    const hidden = await add(blind);
    await blind.send(blind.alice, blind.channel, `${hidden.acme}> called`);
    expect(await blind.use("read_messages", { conversation: "#general" })).toContain(`${hidden.acme}> called`);
    expect(await blind.use("find_mentions", { of: `${hidden.acme}>` })).toMatch(/^ERROR: You don't have access to customers/);
  });

  it("reads and writes resources a passage at a time", async () => {
    const { use, snapshot, call, alice } = await world();
    expect(await use("list_resources")).toBe("None yet.");
    expect(await use("create_resource", { title: "How we deploy", body: "# Steps\n\n1. Test\n2. Ship" })).toMatch(/^Added <resource:\w+\|How we deploy>\nhttp:\/\/kaisha.test\/#\/resources\/\w+$/);
    expect(await use("edit_resource", { resource: "how we deploy", find: "1. Test", replace: "1. Test it", append: "Then rest." })).toMatch(/^Changed How we deploy/);
    expect(await use("read_resource", { resource: "How we deploy" })).toMatch(/changed by helper[\s\S]*\n\n# Steps\n\n1\. Test it\n2\. Ship\n\nThen rest\.$/);
    expect(await use("edit_resource", { resource: "How we deploy", find: "Fly", replace: "" })).toMatch(/^ERROR: That passage isn't in there/);
    expect(await use("edit_resource", { resource: "How we deploy", find: "t", replace: "" })).toMatch(/^ERROR: That passage is in there \d+ times/);
    expect(await use("edit_resource", { resource: "Other", title: "X" })).toMatch(/^ERROR: There's no resource Other/);
    expect(await use("search", { query: "steps ship" })).toMatch(/Resources:\n<resource:\w+\|How we deploy>/);
    const [made] = (await snapshot()).resources;
    await call(alice, "/api/resources", { title: "By alice", body: `See <resource:${made!.id}>` });
    expect(await use("read_resource", { resource: "By alice" })).toContain(`See <resource:${made!.id}|How we deploy>`);
    expect(await use("find_mentions", { of: `<resource:${made!.id}>` })).toContain("By alice");
    expect(await use("delete_resource", { resource: "By alice" })).toMatch(/^ERROR: Agents can only delete/);
    expect(await use("delete_resource", { resource: made!.id })).toBe("Deleted How we deploy.");
  });
});
