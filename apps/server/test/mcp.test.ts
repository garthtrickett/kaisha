import type { Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { setup } from "./helpers";

async function world() {
  const t = setup();
  const alice = await t.login("alice");
  const { key } = await (await t.call(alice, "/api/agents", { name: "helper" })).json();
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
});
