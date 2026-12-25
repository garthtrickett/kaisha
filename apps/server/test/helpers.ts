import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SyncFrame } from "@kaisha/protocol";
import { expect, onTestFinished } from "vitest";
import type { Alarm } from "../src/alerts";
import { createApp } from "../src/app";
import { ensureDefaultChannel } from "../src/chat";
import { openDb, type Db } from "../src/db";
import { createGitHub } from "../src/github";
import type { MediaTools } from "../src/files";
import type { MailGateway, OutgoingEmail, SendResult } from "../src/email";
import type { Mail } from "../src/mail";
import type { Notification } from "../src/push";
import type { Voice } from "../src/voice";
import type { Broadcaster, Recorded } from "../src/sync";

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kaisha-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** For tests that aren't about converting anything. */
export const noTools: MediaTools = {
  probe: async () => ({ streams: [], format: {} }),
  convert: async () => {},
  transcribe: async () => "",
  shrink: async () => Buffer.from("small"),
};

export function setup(opts: { devLogin?: boolean; allowedEmails?: string[]; github?: typeof fetch; media?: MediaTools; alarm?: Alarm; voice?: Voice } = {}) {
  const db: Db = openDb(":memory:");
  ensureDefaultChannel(db);
  const frames: SyncFrame[] = [];
  const recorded: Recorded[] = [];
  const mail: Mail[] = [];
  const notified: { to: readonly string[]; notification: Notification }[] = [];
  const emails: OutgoingEmail[] = [];
  /** Everyone has a mailbox. `sending.result` is what Gmail answers. */
  const sending: { result: SendResult } = { result: { status: "sent" } };
  const mailGateway: MailGateway = {
    addressOf: () => "me@mail.test",
    changed: () => {},
    send: async (_userId, email) => (emails.push(email), sending.result),
    /** The first attachment is a page, the others are pictures. */
    attachment: async (_userId, uid, index) =>
      index ? { name: `${uid}-${index}.png`, type: "image/png", content: Buffer.from("pixels") } : { name: `${uid}-0.html`, type: "text/html", content: Buffer.from("<b>") },
  };
  const filesDir = join(tempDir(), "files");
  const disconnected: string[] = [];
  const live: Broadcaster = {
    broadcast: (r) => {
      recorded.push(r);
      frames.push(r.frame);
    },
    disconnect: (userId) => void disconnected.push(userId),
  };
  const app = createApp({
    db,
    live,
    notify: (to, notification) => to.length && notified.push({ to, notification }),
    mail: mailGateway,
    github: createGitHub(opts.github ?? (async () => new Response("{}", { status: 404 }))),
    media: opts.media ?? null,
    alarm: opts.alarm ?? null,
    voice: opts.voice ?? null,
    filesDir,
    devLogin: opts.devLogin ?? true,
    appUrl: "http://kaisha.test",
    allowedEmails: opts.allowedEmails ?? [],
    support: { name: "Acme support", hint: "" },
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

  return { db, live, app, disconnected, frames, recorded, mail, emails, sending, notified, filesDir, login, call, general, send };
}
