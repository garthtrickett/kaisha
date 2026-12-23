import type { Channel, Message, Reaction, Unread } from "@kaisha/protocol";
import { transaction, type Db } from "../db";
import { ATTACHMENT_JSON } from "../files";
import { newId } from "../id";
import { recordEvent, type Broadcaster } from "../sync";
import type { Place } from "./rules";

/** A channel as stored: public channels, DMs and the discussion under each issue. */
export type StoredChannel = Channel & Place & { watchers: readonly string[] };

type ChannelRow = {
  id: string;
  name: string;
  kind: Place["kind"];
  members: string | null;
  watchers: string;
  created_at: number;
};
const toStored = (r: ChannelRow): StoredChannel => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  members: r.members ? (JSON.parse(r.members) as string[]) : null,
  watchers: JSON.parse(r.watchers) as string[],
  createdAt: r.created_at,
});
export const toChannel = (c: StoredChannel): Channel => ({
  id: c.id,
  name: c.name,
  members: c.members,
  createdAt: c.createdAt,
});

/** SQL condition: the user bound to the next `?` may see channel `c`. */
const VISIBLE = "(c.members IS NULL OR EXISTS (SELECT 1 FROM json_each(c.members) WHERE value = ?))";

type MessageRow = {
  id: string;
  version: number;
  channel_id: string;
  author_id: string;
  body: string;
  parent_id: string | null;
  client_id: string | null;
  mentions: string;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  reply_count: number;
  reactions: string;
  attachments: string;
};

function groupReactions(rows: readonly { emoji: string; userId: string }[]): Reaction[] {
  const groups = new Map<string, string[]>();
  for (const r of rows) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), r.userId]);
  return [...groups].map(([emoji, userIds]) => ({ emoji, userIds }));
}

const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  version: r.version,
  channelId: r.channel_id,
  authorId: r.author_id,
  body: r.body,
  parentId: r.parent_id,
  clientId: r.client_id,
  replyCount: r.reply_count,
  mentions: JSON.parse(r.mentions) as string[],
  reactions: groupReactions(JSON.parse(r.reactions) as { emoji: string; userId: string }[]),
  attachments: JSON.parse(r.attachments) as Message["attachments"],
  createdAt: r.created_at,
  editedAt: r.edited_at,
  deletedAt: r.deleted_at,
});

const MESSAGE_SELECT = `
  SELECT m.*,
    (SELECT COUNT(*) FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL) AS reply_count,
    (SELECT json_group_array(json_object('emoji', emoji, 'userId', user_id))
       FROM (SELECT emoji, user_id FROM reactions WHERE message_id = m.id ORDER BY created_at, rowid)) AS reactions,
    (SELECT json_group_array(${ATTACHMENT_JSON})
       FROM (SELECT * FROM files WHERE message_id = m.id ORDER BY id)) AS attachments
  FROM messages m`;

/** Sorts after every id produced by newId (base36 + hex). */
const AFTER_ALL_IDS = "~";

// --- Channels ---

/** Public channels and the user's own DMs. */
export function listChannels(db: Db, userId: string): Channel[] {
  const rows = db
    .prepare(`SELECT c.* FROM channels c WHERE c.kind != 'issue' AND ${VISIBLE} ORDER BY c.name`)
    .all(userId) as ChannelRow[];
  return rows.map((r) => toChannel(toStored(r)));
}

/** Null when it doesn't exist or this user may not see it; callers can't tell which. */
export function channelFor(db: Db, id: string, userId: string): StoredChannel | null {
  const row = db.prepare(`SELECT c.* FROM channels c WHERE c.id = ? AND ${VISIBLE}`).get(id, userId) as
    | ChannelRow
    | undefined;
  return row ? toStored(row) : null;
}

export function channelByName(db: Db, name: string): StoredChannel | null {
  const row = db.prepare("SELECT * FROM channels WHERE name = ?").get(name) as ChannelRow | undefined;
  return row ? toStored(row) : null;
}

export function insertChannel(
  db: Db,
  input: { name: string; kind: Place["kind"]; members?: readonly string[]; watchers?: readonly string[] },
): StoredChannel {
  const channel: StoredChannel = {
    id: newId(),
    name: input.name,
    kind: input.kind,
    members: input.members ? [...input.members] : null,
    watchers: input.watchers ?? [],
    createdAt: Date.now(),
  };
  db.prepare(
    "INSERT INTO channels (id, name, kind, members, watchers, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    channel.id,
    channel.name,
    channel.kind,
    channel.members && JSON.stringify(channel.members),
    JSON.stringify(channel.watchers),
    channel.createdAt,
  );
  return channel;
}

export function setWatchers(db: Db, channelId: string, userIds: readonly string[]): void {
  db.prepare("UPDATE channels SET watchers = ? WHERE id = ?").run(JSON.stringify(userIds), channelId);
}

export function ensureDefaultChannel(db: Db): void {
  if (!db.prepare("SELECT 1 FROM channels WHERE kind = 'channel'").get()) {
    insertChannel(db, { name: "general", kind: "channel" });
  }
}

// --- Messages ---

export function getMessage(db: Db, id: string): Message | null {
  const row = db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(id) as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

export function messagesById(db: Db, ids: readonly string[]): Message[] {
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids)) as MessageRow[];
  return rows.map(toMessage);
}

export function messageByClientId(db: Db, authorId: string, clientId: string): Message | null {
  const row = db
    .prepare(`${MESSAGE_SELECT} WHERE m.author_id = ? AND m.client_id = ?`)
    .get(authorId, clientId) as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

/** Up to `count` top-level messages before a cursor, newest first. */
export function topLevelBefore(db: Db, channelId: string, before: string | undefined, count: number): Message[] {
  const rows = db
    .prepare(
      `${MESSAGE_SELECT} WHERE m.channel_id = ? AND m.parent_id IS NULL AND m.id < ? ORDER BY m.id DESC LIMIT ?`,
    )
    .all(channelId, before || AFTER_ALL_IDS, count) as MessageRow[];
  return rows.map(toMessage);
}

export function replies(db: Db, parentId: string): Message[] {
  const rows = db.prepare(`${MESSAGE_SELECT} WHERE m.parent_id = ? ORDER BY m.id`).all(parentId) as MessageRow[];
  return rows.map(toMessage);
}

export function searchMessages(db: Db, userId: string, query: string): Message[] {
  const rows = db
    .prepare(
      `${MESSAGE_SELECT} JOIN channels c ON c.id = m.channel_id
       WHERE (m.id IN (SELECT id FROM message_search WHERE message_search MATCH ?1)
           OR m.id IN (SELECT f.message_id FROM transcript_search s JOIN files f ON f.id = s.file_id WHERE transcript_search MATCH ?1))
         AND m.deleted_at IS NULL AND ${VISIBLE}
       ORDER BY m.id DESC LIMIT 30`,
    )
    .all(query, userId) as MessageRow[];
  return rows.map(toMessage);
}

/** Every message this user may see with one of these in it, newest first. */
export function messagesContaining(db: Db, userId: string, parts: readonly string[]): Message[] {
  const rows = db
    .prepare(
      `${MESSAGE_SELECT} JOIN channels c ON c.id = m.channel_id
       WHERE m.deleted_at IS NULL AND ${VISIBLE} AND EXISTS (SELECT 1 FROM json_each(?) p WHERE instr(m.body, p.value))
       ORDER BY m.id DESC`,
    )
    .all(userId, JSON.stringify(parts)) as MessageRow[];
  return rows.map(toMessage);
}

/**
 * Applies `write` to a message, bumps its version and announces the result to
 * everyone who can see it.
 */
export function changeMessage(
  db: Db,
  live: Broadcaster,
  channel: StoredChannel,
  messageId: string,
  write: () => void,
): Message {
  const { message, recorded } = transaction(db, () => {
    write();
    db.prepare("UPDATE messages SET version = version + 1 WHERE id = ?").run(messageId);
    const message = getMessage(db, messageId)!;
    return { message, recorded: recordEvent(db, { type: "message.updated", message }, channel.members) };
  });
  live.broadcast(recorded);
  return message;
}

export function canSeeMessage(db: Db, messageId: string, userId: string): boolean {
  const message = getMessage(db, messageId);
  return message !== null && channelFor(db, message.channelId, userId) !== null;
}

/** `changeMessage` for something that happened to a message by itself, like its video becoming ready. */
export function changeStoredMessage(db: Db, live: Broadcaster, messageId: string, write: () => void): void {
  const row = db.prepare("SELECT c.* FROM channels c JOIN messages m ON m.channel_id = c.id WHERE m.id = ?").get(messageId);
  changeMessage(db, live, toStored(row as ChannelRow), messageId, write);
}

// --- Unread ---

/**
 * What the user hasn't seen, per channel. Someone who has never opened a
 * channel starts from when they joined: ids are time-sortable, so their own
 * user id works as that cursor.
 */
export function unreadFor(db: Db, userId: string): Record<string, Unread> {
  const rows = db
    .prepare(
      `SELECT c.id, SUM(m.parent_id IS NULL) AS count,
         SUM(EXISTS (SELECT 1 FROM json_each(m.mentions) WHERE value = ?)) AS mentions
       FROM channels c
       JOIN messages m ON m.channel_id = c.id
       LEFT JOIN channel_reads r ON r.channel_id = c.id AND r.user_id = ?
       WHERE ${VISIBLE} AND m.author_id != ? AND m.deleted_at IS NULL
         AND m.id > COALESCE(r.last_read_id, ?)
       GROUP BY c.id`,
    )
    .all(userId, userId, userId, userId, userId) as { id: string; count: number; mentions: number }[];
  return Object.fromEntries(rows.map((r) => [r.id, { count: r.count, mentions: r.mentions }]));
}

/** The newest message this user has seen there, in or out of a thread. */
export function lastRead(db: Db, userId: string, channelId: string): string | null {
  const row = db.prepare("SELECT last_read_id FROM channel_reads WHERE user_id = ? AND channel_id = ?").get(userId, channelId);
  return (row as { last_read_id: string } | undefined)?.last_read_id ?? null;
}

export function markRead(db: Db, userId: string, channelId: string): void {
  db.prepare(
    `INSERT INTO channel_reads (user_id, channel_id, last_read_id)
     SELECT ?, ?, COALESCE(MAX(id), '') FROM messages WHERE channel_id = ?
     ON CONFLICT (user_id, channel_id) DO UPDATE SET last_read_id = excluded.last_read_id`,
  ).run(userId, channelId, channelId);
}
