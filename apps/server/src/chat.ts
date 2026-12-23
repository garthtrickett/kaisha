/** Chat slice: channels, messages and threads. */
import {
  CreateChannelRequest,
  SendMessageRequest,
  type Channel,
  type Message,
  type MessagePage,
} from "@kaisha/protocol";
import { Hono } from "hono";
import type { AuthedEnv } from "./auth";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId } from "./id";
import { recordEvent, type Broadcaster } from "./sync";

// --- Pure rules ---

/** Why `parent` can't take a reply in `channelId`, or null if it can. */
export function replyProblem(parent: Message | null, channelId: string): string | null {
  if (!parent || parent.channelId !== channelId) return "Thread parent is not in this channel";
  if (parent.parentId) return "Replies cannot have replies";
  return null;
}

/** Turns `limit + 1` newest-first rows into an oldest-first page. */
export function toPage(newestFirst: readonly Message[], limit: number): MessagePage {
  return {
    messages: newestFirst.slice(0, limit).reverse(),
    hasMore: newestFirst.length > limit,
  };
}

export const clampLimit = (raw: string | undefined): number =>
  Math.min(Math.max(Number(raw) || 50, 1), 100);

// --- Queries ---

type ChannelRow = { id: string; name: string; created_at: number };
const toChannel = (r: ChannelRow): Channel => ({ id: r.id, name: r.name, createdAt: r.created_at });

type MessageRow = {
  id: string;
  channel_id: string;
  author_id: string;
  body: string;
  parent_id: string | null;
  client_id: string | null;
  created_at: number;
  edited_at: number | null;
  reply_count: number;
};
const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  channelId: r.channel_id,
  authorId: r.author_id,
  body: r.body,
  parentId: r.parent_id,
  clientId: r.client_id,
  replyCount: r.reply_count,
  createdAt: r.created_at,
  editedAt: r.edited_at,
});

const MESSAGE_SELECT = `
  SELECT m.id, m.channel_id, m.author_id, m.body, m.parent_id, m.client_id, m.created_at, m.edited_at,
    (SELECT COUNT(*) FROM messages r WHERE r.parent_id = m.id) AS reply_count
  FROM messages m`;

/** Sorts after every id produced by newId (base36 + hex). */
const AFTER_ALL_IDS = "~";

export function listChannels(db: Db): Channel[] {
  return (
    db.prepare("SELECT id, name, created_at FROM channels ORDER BY name").all() as ChannelRow[]
  ).map(toChannel);
}

function getChannel(db: Db, id: string): Channel | null {
  const row = db.prepare("SELECT id, name, created_at FROM channels WHERE id = ?").get(id) as
    | ChannelRow
    | undefined;
  return row ? toChannel(row) : null;
}

function insertChannel(db: Db, channel: Channel): void {
  db.prepare("INSERT INTO channels (id, name, created_at) VALUES (?, ?, ?)").run(
    channel.id,
    channel.name,
    channel.createdAt,
  );
}

function getMessage(db: Db, id: string): Message | null {
  const row = db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(id) as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

function messageByClientId(db: Db, authorId: string, clientId: string): Message | null {
  const row = db
    .prepare(`${MESSAGE_SELECT} WHERE m.author_id = ? AND m.client_id = ?`)
    .get(authorId, clientId) as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

export function ensureDefaultChannel(db: Db): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM channels").get() as { n: number };
  if (n === 0) insertChannel(db, { id: newId(), name: "general", createdAt: Date.now() });
}

// --- Routes ---

export function chatRoutes({ db, live }: { db: Db; live: Broadcaster }) {
  return new Hono<AuthedEnv>()
    .post("/channels", async (c) => {
      const { name } = await parseBody(c, CreateChannelRequest);
      if (db.prepare("SELECT 1 FROM channels WHERE name = ?").get(name)) {
        throw new HttpError(409, `#${name} already exists`);
      }
      const channel: Channel = { id: newId(), name, createdAt: Date.now() };
      const frame = transaction(db, () => {
        insertChannel(db, channel);
        return recordEvent(db, { type: "channel.created", channel });
      });
      live.broadcast(frame);
      return c.json({ channel }, 201);
    })

    .get("/channels/:id/messages", (c) => {
      const channelId = c.req.param("id");
      if (!getChannel(db, channelId)) throw new HttpError(404, "Channel not found");

      const parentId = c.req.query("parentId");
      if (parentId) {
        const parent = getMessage(db, parentId);
        if (!parent || parent.channelId !== channelId) throw new HttpError(404, "Thread not found");
        const rows = db
          .prepare(`${MESSAGE_SELECT} WHERE m.parent_id = ? ORDER BY m.id ASC`)
          .all(parentId) as MessageRow[];
        return c.json<MessagePage>({ messages: rows.map(toMessage), hasMore: false });
      }

      const limit = clampLimit(c.req.query("limit"));
      const rows = db
        .prepare(
          `${MESSAGE_SELECT} WHERE m.channel_id = ? AND m.parent_id IS NULL AND m.id < ?
           ORDER BY m.id DESC LIMIT ?`,
        )
        .all(channelId, c.req.query("before") || AFTER_ALL_IDS, limit + 1) as MessageRow[];
      return c.json(toPage(rows.map(toMessage), limit));
    })

    .post("/channels/:id/messages", async (c) => {
      const req = await parseBody(c, SendMessageRequest);
      const channelId = c.req.param("id");
      const author = c.get("user");
      if (!getChannel(db, channelId)) throw new HttpError(404, "Channel not found");

      // Retried sends return the original message instead of posting twice.
      const existing = messageByClientId(db, author.id, req.clientId);
      if (existing) return c.json({ message: existing }, 200);

      const parentId = req.parentId ?? null;
      if (parentId) {
        const problem = replyProblem(getMessage(db, parentId), channelId);
        if (problem) throw new HttpError(400, problem);
      }

      const message: Message = {
        id: newId(),
        channelId,
        authorId: author.id,
        body: req.body,
        parentId,
        clientId: req.clientId,
        replyCount: 0,
        createdAt: Date.now(),
        editedAt: null,
      };
      const frame = transaction(db, () => {
        db.prepare(
          `INSERT INTO messages (id, channel_id, author_id, body, parent_id, client_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          message.id,
          message.channelId,
          message.authorId,
          message.body,
          message.parentId,
          message.clientId,
          message.createdAt,
        );
        return recordEvent(db, { type: "message.created", message });
      });
      live.broadcast(frame);
      return c.json({ message }, 201);
    });
}
