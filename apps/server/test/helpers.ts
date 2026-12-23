import type { SyncFrame } from "@kaisha/protocol";
import { expect } from "vitest";
import { createApp } from "../src/app";
import { ensureDefaultChannel } from "../src/chat";
import { openDb, type Db } from "../src/db";

export function setup(opts: { devLogin?: boolean } = {}) {
  const db: Db = openDb(":memory:");
  ensureDefaultChannel(db);
  const frames: SyncFrame[] = [];
  const app = createApp({
    db,
    live: { broadcast: (f) => frames.push(f) },
    devLogin: opts.devLogin ?? true,
    secureCookies: false,
  });

  async function login(name = "alice"): Promise<string> {
    const res = await app.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }

  function call(cookie: string, path: string, body?: unknown) {
    return app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function general(cookie: string): Promise<string> {
    const snap = await (await call(cookie, "/api/snapshot")).json();
    return snap.channels.find((c: { name: string }) => c.name === "general").id;
  }

  let n = 0;
  const send = (cookie: string, channelId: string, body: string, parentId?: string) =>
    call(cookie, `/api/channels/${channelId}/messages`, { body, parentId, clientId: `c${n++}` });

  return { db, app, frames, login, call, general, send };
}
