/** Posting a message: storing it, telling everyone who can see it, and notifying whoever it's for. */
import { mentionedUserIds, type Message, type User } from "@kaisha/protocol";
import { activeUsers } from "../auth";
import { transaction, type Db } from "../db";
import { attachFiles } from "../files";
import { newId } from "../id";
import { deliver } from "../inbox";
import { withNames } from "../names";
import type { Notification, Notify } from "../push";
import { recordEvent, type Broadcaster } from "../sync";
import { changeMessage, getMessage, replies, type StoredChannel } from "./queries";
import { inboxEntry, notificationFor, notifyTargets } from "./rules";

export interface PostDeps {
  db: Db;
  live: Broadcaster;
  notify: Notify;
  /** Told of every new message, with who was notified of it. */
  onMessage: (message: Message, notification: Notification, notified: readonly string[]) => void;
}

export type NewMessage = Readonly<{
  body: string;
  clientId: string;
  parent?: Message | null;
  attachmentIds?: readonly string[];
  /** Said differently on phones, for a call that's ringing. */
  notifyAs?: Partial<Notification>;
}>;

/** Whether the author may post it there has been checked by now. */
export function postMessage({ db, live, notify, onMessage }: PostDeps, channel: StoredChannel, author: User, input: NewMessage): Message {
  const { body, clientId, parent = null, attachmentIds = [], notifyAs } = input;
  const id = newId();
  const mentions = mentionedUserIds(body, activeUsers(db)).filter((u) => !channel.members || channel.members.includes(u));
  const threadUserIds = parent ? [parent.authorId, ...replies(db, parent.id).map((r) => r.authorId)] : [];
  const { message, targets, recorded } = transaction(db, () => {
    db.prepare(
      `INSERT INTO messages (id, channel_id, author_id, body, parent_id, client_id, mentions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, channel.id, author.id, body, parent?.id ?? null, clientId, JSON.stringify(mentions), Date.now());
    attachFiles(db, attachmentIds, { kind: "chat", messageId: id });
    const message = getMessage(db, id)!;
    const targets = notifyTargets({ message, members: channel.members, watchers: channel.watchers, threadUserIds });
    const recorded = [
      recordEvent(db, { type: "message.created", message }, channel.members),
      ...targets.map((userId) => deliver(db, inboxEntry(message, channel, userId))),
    ];
    return { message, targets, recorded };
  });
  recorded.forEach((r) => live.broadcast(r));
  // The parent's reply count changed; `message` is already stored, so this only announces it.
  if (parent) changeMessage(db, live, channel, parent.id, () => {});

  const notification: Notification = { ...notificationFor(message, author.name, channel, (text) => withNames(db, text)), ...notifyAs };
  notify(targets, notification);
  onMessage(message, notification, targets);
  return message;
}
