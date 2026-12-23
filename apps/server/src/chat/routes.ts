/** Chat slice: channels, direct messages, threads, reactions and search. */
import {
  CreateChannelRequest,
  EditMessageRequest,
  Emoji,
  OpenDmRequest,
  SendMessageRequest,
  mentionedUserIds,
  type Message,
  type MessagePage,
  type SearchResponse,
} from "@kaisha/protocol";
import { Hono } from "hono";
import { activeUsers, type AuthedEnv } from "../auth";
import { transaction, type Db } from "../db";
import { searchThreads } from "../email";
import { attachFiles, removeFromDisk, unattachable } from "../files";
import { HttpError, parseBody } from "../http";
import { newId } from "../id";
import { deliver } from "../inbox";
import type { Notification, Notify } from "../push";
import { customerIdsNamed, withCustomerNames } from "../support";
import { recordEvent, type Broadcaster } from "../sync";
import {
  changeMessage,
  channelByName,
  channelFor,
  getMessage,
  insertChannel,
  markRead,
  messageByClientId,
  replies,
  searchMessages,
  toChannel,
  topLevelBefore,
  type StoredChannel,
} from "./queries";
import {
  changeProblem,
  clampLimit,
  ftsQuery,
  inboxEntry,
  notificationFor,
  notifyTargets,
  replyProblem,
  toPage,
} from "./rules";

export interface ChatDeps {
  db: Db;
  live: Broadcaster;
  notify: Notify;
  filesDir: string;
  /** Told of every new message, with who was notified of it. */
  onMessage: (message: Message, notification: Notification, notified: readonly string[]) => void;
}

export function chatRoutes({ db, live, notify, filesDir, onMessage }: ChatDeps) {
  function needChannel(id: string, userId: string): StoredChannel {
    const channel = channelFor(db, id, userId);
    if (!channel) throw new HttpError(404, "Channel not found");
    return channel;
  }

  function needMessage(id: string, userId: string): { message: Message; channel: StoredChannel } {
    const message = getMessage(db, id);
    const channel = message && channelFor(db, message.channelId, userId);
    if (!channel) throw new HttpError(404, "Message not found");
    return { message, channel };
  }

  function needOwnMessage(id: string, userId: string) {
    const found = needMessage(id, userId);
    const problem = changeProblem(found.message, userId);
    if (problem) throw new HttpError(403, problem);
    return found;
  }

  function setReaction(messageId: string, userId: string, rawEmoji: string, on: boolean): Message {
    const emoji = Emoji.safeParse(rawEmoji);
    if (!emoji.success) throw new HttpError(400, "Not an emoji");
    const { message, channel } = needMessage(messageId, userId);
    if (message.deletedAt) throw new HttpError(400, "That message was deleted");
    const has = message.reactions.some((r) => r.emoji === emoji.data && r.userIds.includes(userId));
    if (has === on) return message;
    return changeMessage(db, live, channel, messageId, () => {
      if (on) {
        db.prepare("INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)").run(
          messageId,
          userId,
          emoji.data,
          Date.now(),
        );
      } else {
        db.prepare("DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").run(
          messageId,
          userId,
          emoji.data,
        );
      }
    });
  }

  return new Hono<AuthedEnv>()
    .post("/channels", async (c) => {
      const { name } = await parseBody(c, CreateChannelRequest);
      if (channelByName(db, name)) throw new HttpError(409, `#${name} already exists`);
      const { channel, recorded } = transaction(db, () => {
        const channel = toChannel(insertChannel(db, { name, kind: "channel" }));
        return { channel, recorded: recordEvent(db, { type: "channel.created", channel }) };
      });
      live.broadcast(recorded);
      return c.json({ channel }, 201);
    })

    .post("/dms", async (c) => {
      const { userId } = await parseBody(c, OpenDmRequest);
      const me = c.get("user").id;
      if (!activeUsers(db).some((u) => u.id === userId)) throw new HttpError(404, "No such person");
      const members = [...new Set([me, userId])].sort();
      const name = `dm:${members.join(":")}`;
      const existing = channelByName(db, name);
      if (existing) return c.json({ channel: toChannel(existing) }, 200);
      const { channel, recorded } = transaction(db, () => {
        const channel = toChannel(insertChannel(db, { name, kind: "dm", members, watchers: members }));
        return { channel, recorded: recordEvent(db, { type: "channel.created", channel }, members) };
      });
      live.broadcast(recorded);
      return c.json({ channel }, 201);
    })

    .get("/channels/:id/messages", (c) => {
      const channel = needChannel(c.req.param("id"), c.get("user").id);
      const parentId = c.req.query("parentId");
      if (parentId) {
        if (getMessage(db, parentId)?.channelId !== channel.id) throw new HttpError(404, "Thread not found");
        return c.json<MessagePage>({ messages: replies(db, parentId), hasMore: false });
      }
      const limit = clampLimit(c.req.query("limit"));
      return c.json(toPage(topLevelBefore(db, channel.id, c.req.query("before"), limit + 1), limit));
    })

    .post("/channels/:id/messages", async (c) => {
      const req = await parseBody(c, SendMessageRequest);
      const author = c.get("user");
      const channel = needChannel(c.req.param("id"), author.id);

      // Retried sends return the original message instead of posting twice.
      const existing = messageByClientId(db, author.id, req.clientId);
      if (existing) return c.json({ message: existing }, 200);

      const parentId = req.parentId ?? null;
      const parent = parentId ? getMessage(db, parentId) : null;
      if (parentId) {
        const problem = replyProblem(parent, channel.id);
        if (problem) throw new HttpError(400, problem);
      }
      if (unattachable(db, req.attachmentIds, author.id).length) {
        throw new HttpError(400, "An attachment is missing. Try adding it again.");
      }

      const id = newId();
      const mentions = mentionedUserIds(req.body, activeUsers(db)).filter(
        (u) => !channel.members || channel.members.includes(u),
      );
      const threadUserIds = parent ? [parent.authorId, ...replies(db, parent.id).map((r) => r.authorId)] : [];
      const { message, targets, recorded } = transaction(db, () => {
        db.prepare(
          `INSERT INTO messages (id, channel_id, author_id, body, parent_id, client_id, mentions, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, channel.id, author.id, req.body, parentId, req.clientId, JSON.stringify(mentions), Date.now());
        attachFiles(db, req.attachmentIds, { kind: "chat", messageId: id });
        const message = getMessage(db, id)!;
        const targets = notifyTargets({
          message,
          members: channel.members,
          watchers: channel.watchers,
          threadUserIds,
        });
        const recorded = [
          recordEvent(db, { type: "message.created", message }, channel.members),
          ...targets.map((userId) => deliver(db, inboxEntry(message, channel, userId))),
        ];
        return { message, targets, recorded };
      });
      recorded.forEach((r) => live.broadcast(r));
      // The parent's reply count changed; `message` is already stored, so this only announces it.
      if (parentId) changeMessage(db, live, channel, parentId, () => {});

      const notification = notificationFor(message, author.name, channel, (text) => withCustomerNames(db, text));
      notify(targets, notification);
      onMessage(message, notification, targets);
      return c.json({ message }, 201);
    })

    .post("/channels/:id/read", (c) => {
      const me = c.get("user").id;
      const channel = needChannel(c.req.param("id"), me);
      const recorded = transaction(db, () => {
        markRead(db, me, channel.id);
        return recordEvent(db, { type: "channel.read", channelId: channel.id }, [me]);
      });
      live.broadcast(recorded);
      return c.json({ ok: true });
    })

    .get("/messages/:id", (c) => c.json({ message: needMessage(c.req.param("id"), c.get("user").id).message }))

    .patch("/messages/:id", async (c) => {
      const { body } = await parseBody(c, EditMessageRequest);
      const { message, channel } = needOwnMessage(c.req.param("id"), c.get("user").id);
      const mentions = mentionedUserIds(body, activeUsers(db)).filter(
        (u) => !channel.members || channel.members.includes(u),
      );
      const updated = changeMessage(db, live, channel, message.id, () =>
        db
          .prepare("UPDATE messages SET body = ?, mentions = ?, edited_at = ? WHERE id = ?")
          .run(body, JSON.stringify(mentions), Date.now(), message.id),
      );
      return c.json({ message: updated });
    })

    .delete("/messages/:id", (c) => {
      const me = c.get("user").id;
      const { message, channel } = needMessage(c.req.param("id"), me);
      if (message.authorId === me && message.deletedAt) return c.json({ message }); // retried delete
      needOwnMessage(message.id, me);
      const updated = changeMessage(db, live, channel, message.id, () => {
        db.prepare("UPDATE messages SET body = '', mentions = '[]', deleted_at = ? WHERE id = ?").run(
          Date.now(),
          message.id,
        );
        db.prepare("DELETE FROM reactions WHERE message_id = ?").run(message.id);
        db.prepare("DELETE FROM files WHERE message_id = ?").run(message.id);
        // Past events still hold the text; replace it so a reconnecting client can't replay it.
        scrubEvents(db, message.id);
      });
      removeFromDisk(filesDir, message.attachments.map((a) => a.id));
      if (message.parentId) changeMessage(db, live, channel, message.parentId, () => {});
      return c.json({ message: updated });
    })

    .put("/messages/:id/reactions/:emoji", (c) =>
      c.json({ message: setReaction(c.req.param("id"), c.get("user").id, c.req.param("emoji"), true) }),
    )
    .delete("/messages/:id/reactions/:emoji", (c) =>
      c.json({ message: setReaction(c.req.param("id"), c.get("user").id, c.req.param("emoji"), false) }),
    )

    .get("/search", (c) => {
      const query = ftsQuery(c.req.query("q") ?? "", (word) => (c.get("support") === "none" ? [] : customerIdsNamed(db, word)));
      const me = c.get("user").id;
      const mailUserId = c.get("mailUserId");
      return c.json<SearchResponse>(
        query
          ? { messages: searchMessages(db, me, query), mail: mailUserId ? searchThreads(db, mailUserId, query) : [] }
          : { messages: [], mail: [] },
      );
    });
}

function scrubEvents(db: Db, messageId: string): void {
  db.prepare(
    `UPDATE events SET event = json_set(event, '$.message.body', '', '$.message.attachments', json('[]'))
     WHERE json_extract(event, '$.message.id') = ?`,
  ).run(messageId);
}
