import type { Server } from "node:http";
import { SyncFrame } from "@kaisha/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { openDb } from "../src/db";
import { startServer } from "../src/server";
import { backlog, MAX_BACKLOG, recordEvent } from "../src/sync";

const user = { id: "u1", name: "a", createdAt: 0 };

describe("event log", () => {
  it("returns frames after a cursor", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 3; i++) recordEvent(db, { type: "user.joined", user: { ...user, id: `u${i}` } });
    expect(backlog(db, 1).map((f) => f.type === "event" && f.seq)).toEqual([2, 3]);
    expect(backlog(db, 3)).toEqual([]);
  });

  it("asks for a reset when the cursor is ahead of the log or too far behind", () => {
    const db = openDb(":memory:");
    recordEvent(db, { type: "user.joined", user });
    expect(backlog(db, 5)).toEqual([{ type: "reset" }]);
    for (let i = 0; i < MAX_BACKLOG + 1; i++) recordEvent(db, { type: "user.joined", user });
    expect(backlog(db, 0)).toEqual([{ type: "reset" }]);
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
      sendMail: async () => {},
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
});
