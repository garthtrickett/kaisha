/**
 * Alerts slice: rings someone's phone, like an alarm, for new messages in the channels and
 * chats they choose. The alarm is a program on this server that knows one phone, so this is
 * only there for the person whose phone that is.
 */
import { spawn } from "node:child_process";
import type { AlertsResponse, Message, User } from "@kaisha/protocol";
import { Hono } from "hono";
import type { z } from "zod";
import { emailOf, type AuthedEnv } from "./auth";
import { channelFor, getMessage, lastRead } from "./chat";
import { transaction, type Db } from "./db";
import { HttpError } from "./http";
import type { Notification, Notify } from "./push";
import { recordEvent, type Broadcaster } from "./sync";

export type Alarm = Readonly<{
  /** Whose phone it is. */
  email: string;
  ring: (text: string) => void;
  /** How long they get to read a message first, so it's quiet while they have the conversation open. */
  waitMs: number;
}>;

export interface AlertDeps {
  db: Db;
  live: Broadcaster;
  notify: Notify;
  alarm: Alarm | null;
}

// --- Pure rules ---

const QUIET_MS = 5 * 60_000;

/** Ids sort by time, so what was read last says whether a message was seen. */
export function shouldRing(messageId: string, lastReadId: string | null, rung: Readonly<{ id: string; at: number }> | null, now: number): boolean {
  const isUnread = (id: string) => lastReadId === null || id > lastReadId;
  if (!isUnread(messageId)) return false;
  // They know about this conversation already, and haven't got to it yet.
  return !(rung && isUnread(rung.id) && now - rung.at < QUIET_MS);
}

const MAX_BYTES = 240;

/** One line, short enough for the alarm. */
export function alarmText({ title, body }: Pick<Notification, "title" | "body">): string {
  const line = `${title}: ${body}`.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (Buffer.byteLength(line) <= MAX_BYTES) return line;
  let short = "";
  for (const char of line) {
    if (Buffer.byteLength(`${short}${char}…`) > MAX_BYTES) break;
    short += char;
  }
  return `${short}…`;
}

// --- Impure ---

/** Runs a program that takes the text on its standard input. */
export const alarmProgram = (path: string) => (text: string): void => {
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "inherit"], timeout: 60_000 });
  let said = "";
  child.stdout.on("data", (d: Buffer) => (said += d.toString()));
  child.stdin.on("error", () => {}); // it exited early; "close" says so
  child.on("error", (err) => console.error("Could not ring:", err.message));
  child.on("close", (code) => code && console.error(`Could not ring (exit ${code}): ${said.trim().slice(0, 200)}`));
  child.stdin.end(text);
};

export function createAlerts({ db, live, notify, alarm }: AlertDeps) {
  /** Whose alerts someone sets: their own, or for an agent, its person's. Null when there's no phone to ring. */
  function ownerFor(user: User): string | null {
    const id = user.agentOf ?? user.id;
    return alarm && emailOf(db, id)?.toLowerCase() === alarm.email.toLowerCase() ? id : null;
  }

  const channelsOf = (userId: string): readonly string[] =>
    (db.prepare("SELECT channel_id FROM alerts WHERE user_id = ? ORDER BY channel_id").all(userId) as { channel_id: string }[]).map((r) => r.channel_id);

  /** The channels that ring, as far as this person or agent may see them. */
  function listFor(user: User): readonly string[] | null {
    const owner = ownerFor(user);
    return owner === null ? null : channelsOf(owner).filter((id) => channelFor(db, id, user.id));
  }

  function set(user: User, channelId: string, on: boolean): readonly string[] {
    const owner = ownerFor(user);
    if (!owner) throw new HttpError(403, "Alerts ring one person's phone, and it isn't yours or your person's");
    if (!channelFor(db, channelId, user.id) || !channelFor(db, channelId, owner)) throw new HttpError(404, "Channel not found");
    const recorded = transaction(db, () => {
      if (on) db.prepare("INSERT INTO alerts (user_id, channel_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(owner, channelId);
      else db.prepare("DELETE FROM alerts WHERE user_id = ? AND channel_id = ?").run(owner, channelId);
      return recordEvent(db, { type: "alerts.changed", channelIds: [...channelsOf(owner)] }, [owner]);
    });
    live.broadcast(recorded);
    return listFor(user)!;
  }

  function ringIfUnread(userId: string, message: Message, notification: Notification): void {
    const row = db.prepare("SELECT rung_id, rung_at FROM alerts WHERE user_id = ? AND channel_id = ?").get(userId, message.channelId) as
      | { rung_id: string | null; rung_at: number | null }
      | undefined;
    if (!row || getMessage(db, message.id)?.deletedAt !== null) return; // turned off or deleted meanwhile
    const rung = row.rung_id === null || row.rung_at === null ? null : { id: row.rung_id, at: row.rung_at };
    const now = Date.now();
    if (!shouldRing(message.id, lastRead(db, userId, message.channelId), rung, now)) return;
    db.prepare("UPDATE alerts SET rung_id = ?, rung_at = ? WHERE user_id = ? AND channel_id = ?").run(message.id, now, userId, message.channelId);
    alarm!.ring(alarmText(notification));
  }

  /** `notified` got a notification already. Whoever else has an alert gets one too: an alarm can't open the message. */
  function arrived(message: Message, notification: Notification, notified: readonly string[]): void {
    if (!alarm) return;
    const rows = db.prepare("SELECT user_id FROM alerts WHERE channel_id = ? AND user_id != ?").all(message.channelId, message.authorId) as { user_id: string }[];
    const userIds = rows.map((r) => r.user_id).filter((id) => emailOf(db, id)?.toLowerCase() === alarm.email.toLowerCase());
    notify(userIds.filter((id) => !notified.includes(id)), notification);
    for (const id of userIds) setTimeout(() => ringIfUnread(id, message, notification), alarm.waitMs).unref();
  }

  const routes = new Hono<AuthedEnv>()
    .put("/:channelId", (c) => c.json<z.infer<typeof AlertsResponse>>({ alerts: [...set(c.get("user"), c.req.param("channelId"), true)] }))
    .delete("/:channelId", (c) => c.json<z.infer<typeof AlertsResponse>>({ alerts: [...set(c.get("user"), c.req.param("channelId"), false)] }));

  return { listFor, arrived, routes };
}
export type Alerts = ReturnType<typeof createAlerts>;
