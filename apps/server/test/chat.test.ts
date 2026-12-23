import type { Message } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { clampLimit, replyProblem, toPage } from "../src/chat";
import { setup } from "./helpers";

const msg = (over: Partial<Message> = {}): Message => ({
  id: "m",
  channelId: "c1",
  authorId: "u",
  body: "",
  parentId: null,
  clientId: null,
  replyCount: 0,
  createdAt: 0,
  editedAt: null,
  ...over,
});

describe("chat rules", () => {
  it("only allows replies to top-level messages in the same channel", () => {
    expect(replyProblem(msg(), "c1")).toBeNull();
    expect(replyProblem(null, "c1")).toMatch(/not in this channel/);
    expect(replyProblem(msg({ channelId: "c2" }), "c1")).toMatch(/not in this channel/);
    expect(replyProblem(msg({ parentId: "p" }), "c1")).toMatch(/cannot have replies/);
  });

  it("pages newest-first rows into oldest-first order", () => {
    const rows = ["5", "4", "3"].map((id) => msg({ id }));
    expect(toPage(rows, 2)).toEqual({ messages: [rows[1], rows[0]], hasMore: true });
    expect(toPage(rows, 3).hasMore).toBe(false);
  });

  it("clamps page limits", () => {
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit("0")).toBe(50);
    expect(clampLimit("-5")).toBe(1);
    expect(clampLimit("1000")).toBe(100);
  });
});

describe("channels", () => {
  it("creates channels with normalized names and rejects duplicates", async () => {
    const { login, call, frames } = setup();
    const a = await login();
    const res = await call(a, "/api/channels", { name: "  Eng-Team " });
    expect(res.status).toBe(201);
    expect((await res.json()).channel.name).toBe("eng-team");
    expect(frames.at(-1)).toMatchObject({ type: "event", event: { type: "channel.created" } });
    expect((await call(a, "/api/channels", { name: "eng-team" })).status).toBe(409);
    expect((await call(a, "/api/channels", { name: "no spaces" })).status).toBe(400);
  });
});

describe("messages", () => {
  it("posts, records an event and lists messages", async () => {
    const { login, general, send, call, frames } = setup();
    const a = await login();
    const ch = await general(a);
    const res = await send(a, ch, " hello ");
    expect(res.status).toBe(201);
    const { message } = await res.json();
    expect(message.body).toBe("hello");
    expect(frames.at(-1)).toMatchObject({ type: "event", event: { type: "message.created", message } });
    const page = await (await call(a, `/api/channels/${ch}/messages`)).json();
    expect(page.messages.map((m: Message) => m.body)).toEqual(["hello"]);
  });

  it("treats a repeated clientId as the same send", async () => {
    const { login, general, call, frames } = setup();
    const a = await login();
    const ch = await general(a);
    const body = { body: "once", clientId: "same" };
    const first = await call(a, `/api/channels/${ch}/messages`, body);
    const retry = await call(a, `/api/channels/${ch}/messages`, body);
    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect((await retry.json()).message.id).toBe((await first.json()).message.id);
    expect(frames.filter((f) => f.type === "event" && f.event.type === "message.created")).toHaveLength(1);
  });

  it("rejects empty bodies, missing clientIds and unknown channels", async () => {
    const { login, general, send, call } = setup();
    const a = await login();
    const ch = await general(a);
    expect((await send(a, ch, "   ")).status).toBe(400);
    expect((await call(a, `/api/channels/${ch}/messages`, { body: "x" })).status).toBe(400);
    expect((await send(a, "nope", "x")).status).toBe(404);
  });

  it("pages with a before cursor", async () => {
    const { login, general, send, call } = setup();
    const a = await login();
    const ch = await general(a);
    for (let i = 0; i < 5; i++) await send(a, ch, `m${i}`);
    const p1 = await (await call(a, `/api/channels/${ch}/messages?limit=2`)).json();
    expect(p1.messages.map((m: Message) => m.body)).toEqual(["m3", "m4"]);
    expect(p1.hasMore).toBe(true);
    const p2 = await (
      await call(a, `/api/channels/${ch}/messages?limit=10&before=${p1.messages[0].id}`)
    ).json();
    expect(p2.messages.map((m: Message) => m.body)).toEqual(["m0", "m1", "m2"]);
    expect(p2.hasMore).toBe(false);
  });

  it("supports one level of threads", async () => {
    const { login, general, send, call } = setup();
    const a = await login();
    const ch = await general(a);
    const other = (await (await call(a, "/api/channels", { name: "other" })).json()).channel.id;
    const { message: root } = await (await send(a, ch, "root")).json();
    const r1 = await send(a, ch, "reply", root.id);
    expect(r1.status).toBe(201);
    const { message: reply } = await r1.json();

    const page = await (await call(a, `/api/channels/${ch}/messages`)).json();
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0].replyCount).toBe(1);

    const thread = await (await call(a, `/api/channels/${ch}/messages?parentId=${root.id}`)).json();
    expect(thread.messages.map((m: Message) => m.body)).toEqual(["reply"]);

    expect((await send(a, ch, "x", reply.id)).status).toBe(400);
    expect((await send(a, other, "x", root.id)).status).toBe(400);
  });
});
