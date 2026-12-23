import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SyncFrame } from "@kaisha/protocol";
import { expect, onTestFinished } from "vitest";
import { createApp } from "../src/app";
import { ensureDefaultChannel } from "../src/chat";
import { openDb, type Db } from "../src/db";
import type { Mail } from "../src/mail";
import type { Notification } from "../src/push";
import type { Recorded } from "../src/sync";

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kaisha-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function setup(opts: { devLogin?: boolean; allowedEmails?: string[] } = {}) {
  const db: Db = openDb(":memory:");
  ensureDefaultChannel(db);
  const frames: SyncFrame[] = [];
  const recorded: Recorded[] = [];
  const mail: Mail[] = [];
  const notified: { to: readonly string[]; notification: Notification }[] = [];
  const filesDir = tempDir();
  const app = createApp({
    db,
    live: {
      broadcast: (r) => {
        recorded.push(r);
        frames.push(r.frame);
      },
    },
    notify: (to, notification) => to.length && notified.push({ to, notification }),
    filesDir,
    devLogin: opts.devLogin ?? true,
    appUrl: "http://kaisha.test",
    allowedEmails: opts.allowedEmails ?? [],
    sendMail: async (m) => void mail.push(m),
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

  function call(cookie: string, path: string, body?: unknown, method?: string) {
    return app.request(path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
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

  return { db, app, frames, recorded, mail, notified, filesDir, login, call, general, send };
}
