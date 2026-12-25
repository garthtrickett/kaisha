import type { Server } from "node:http";
import { SyncFrame } from "@kaisha/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { openDb } from "../src/db";
import { startServer } from "../src/server";
import { tempDir } from "./helpers";
import { backlog, MAX_BACKLOG, recordEvent } from "../src/sync";

const user = { id: "u1", name: "a", createdAt: 0, agentOf: null, removed: false };
const viewer = (id: string) => ({ user: { ...user, id }, support: "answer" as const, mailUserId: id });

describe("event log", () => {
  it("returns frames after a cursor", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 3; i++) recordEvent(db, { type: "user.joined", user: { ...user, id: `u${i}` } });
    expect(backlog(db, 1, viewer("u1")).map((f) => f.type === "event" && f.seq)).toEqual([2, 3]);
    expect(backlog(db, 3, viewer("u1"))).toEqual([]);
  });

  it("asks for a reset when the cursor is ahead of the log or too far behind", () => {
    const db = openDb(":memory:");
    recordEvent(db, { type: "user.joined", user });
    expect(backlog(db, 5, viewer("u1"))).toEqual([{ type: "reset" }]);
    for (let i = 0; i < MAX_BACKLOG + 1; i++) recordEvent(db, { type: "user.joined", user });
    expect(backlog(db, 0, viewer("u1"))).toEqual([{ type: "reset" }]);
  });
});

describe("private events", () => {
  it("replays them only to their audience", () => {
    const db = openDb(":memory:");
    recordEvent(db, { type: "channel.read", channelId: "c" }, ["u1"]);
    recordEvent(db, { type: "user.joined", user });
    const seqs = (userId: string) => backlog(db, 0, viewer(userId)).map((f) => f.type === "event" && f.seq);
    expect(seqs("u1")).toEqual([1, 2]);
    expect(seqs("u2")).toEqual([2]);
  });

  it("resets clients when an old event no longer parses", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO events (event, created_at) VALUES (?, 0)").run('{"type":"ancient"}');
    expect(backlog(db, 0, viewer("u1"))).toEqual([{ type: "reset" }]);
  });
});

describe("live sync over WebSocket", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

  async function start() {
    const started = await startServer({
      db: openDb(":memory:"),
      port: 0,
      host: "127.0.0.1",
      devLogin: true,
      appUrl: "http://kaisha.test",
      allowedEmails: [],
      support: { name: "Support", hint: "" },
      media: null,
      alarm: null,
      voice: null,
      sendMail: async () => {},
      filesDir: tempDir(),
    });
    server = started.server;
    const base = `127.0.0.1:${started.port}`;
    const http = (path: string, init: RequestInit = {}) => fetch(`http://${base}${path}`, init);
    return { base, http };
  }

  function collect(ws: WebSocket, count: number): Promise<SyncFrame[]> {
    const frames: SyncFrame[] = [];
    return new Promise((resolve, reject) => {
      ws.on("message", (data) => {
        frames.push(SyncFrame.parse(JSON.parse(String(data))));
        if (frames.length === count) resolve(frames);
      });
      ws.on("error", reject);
    });
  }

  it("rejects unauthenticated and cross-origin sockets", async () => {
    const { base, http } = await start();
    const anon = new WebSocket(`ws://${base}/ws`);
    await expect(new Promise((_, rej) => anon.on("error", rej))).rejects.toThrow(/401/);

    const login = await http("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const evil = new WebSocket(`ws://${base}/ws`, { headers: { cookie, origin: "https://evil.example" } });
    await expect(new Promise((_, rej) => evil.on("error", rej))).rejects.toThrow(/403/);
  });

  it("lets an agent listen with its API key, and nobody with a wrong one", async () => {
    const { base, http } = await start();
    const json = { "content-type": "application/json" };
    const login = await http("/api/auth/dev-login", { method: "POST", headers: json, body: JSON.stringify({ name: "alice" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const made = await http("/api/agents", { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ name: "helper" }) });
    const { key, agent } = await made.json();
    const ws = new WebSocket(`ws://${base}/ws?after=0`, { headers: { authorization: `Bearer ${key}` } });
    expect(await collect(ws, 2)).toMatchObject([{ event: { user: { name: "alice" } } }, { event: { user: { name: "helper" } } }]);
    // Removing it ends the connection it already has.
    const closed = new Promise((r) => ws.on("close", r));
    await http(`/api/agents/${agent.user.id}`, { method: "DELETE", headers: { cookie } });
    expect(await closed).toBe(4001);
    const wrong = new WebSocket(`ws://${base}/ws`, { headers: { cookie, authorization: "Bearer nope" } });
    await expect(new Promise((_, rej) => wrong.on("error", rej))).rejects.toThrow(/401/);
  });

  it("replays missed events from the cursor, then streams live ones", async () => {
    const { base, http } = await start();
    const login = await http("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const json = { cookie, "content-type": "application/json" };
    const snap = await (await http("/api/snapshot", { headers: { cookie } })).json();
    const general = snap.channels[0].id;
    const post = (body: string) =>
      http(`/api/channels/${general}/messages`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ body, clientId: body }),
      });

    // Sent while "offline", after the snapshot was taken.
    await post("missed");

    const ws = new WebSocket(`ws://${base}/ws?after=${snap.seq}`, { headers: { cookie } });
    const frames = collect(ws, 2);
    await new Promise((r) => ws.on("open", r));
    await post("live");

    const got = await frames;
    ws.close();
    const bodies = got.map((f) => f.type === "event" && f.event.type === "message.created" && f.event.message.body);
    expect(bodies).toEqual(["missed", "live"]);
    const seqs = got.map((f) => (f.type === "event" ? f.seq : -1));
    expect(seqs).toEqual([snap.seq + 1, snap.seq + 2]);
  });

  it("delivers a DM only to its members' sockets", async () => {
    const { base, http } = await start();
    const signIn = async (name: string) => {
      const res = await http("/api/auth/dev-login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      return { cookie: res.headers.get("set-cookie")!.split(";")[0]!, id: (await res.json()).user.id as string };
    };
    const [a, b, eve] = [await signIn("alice"), await signIn("bob"), await signIn("eve")];
    const post = (path: string, body: unknown) =>
      http(path, {
        method: "POST",
        headers: { cookie: a.cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((r) => r.json());
    const listen = async (cookie: string) => {
      const seen: string[] = [];
      const ws = new WebSocket(`ws://${base}/ws`, { headers: { cookie } });
      ws.on("message", (d) => seen.push(String(d)));
      await new Promise((r) => ws.on("open", r));
      return { ws, seen };
    };
    const [bob, spy] = [await listen(b.cookie), await listen(eve.cookie)];
    const { channel } = await post("/api/dms", { userId: b.id });
    await post(`/api/channels/${channel.id}/messages`, { body: "secret", clientId: "1" });
    await post("/api/channels", { name: "public" }); // everyone sees this one, so it marks the end
    await expect.poll(() => spy.seen.length).toBeGreaterThan(0);
    await expect.poll(() => bob.seen.join("")).toContain("public");
    expect(bob.seen.join("")).toContain("secret");
    expect(spy.seen).toHaveLength(1);
    expect(spy.seen[0]).toContain("public");
    bob.ws.close();
    spy.ws.close();
  });
});
