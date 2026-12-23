/** The local copy of each mailbox. */
import { gunzipSync, gzipSync } from "node:zlib";
import type { InboxItem, MailMessage, MailThread } from "@kaisha/protocol";
import { transaction, type Db } from "../db";
import { deliver, itemAbout, openItems, setItemState } from "../inbox";
import { recordEvent, type Broadcaster, type Recorded } from "../sync";
import { gmailAfterState, nameOf, needsAttention, previewOf, stateAfterGmail, type IncomingMail, type MailFlags } from "./rules";

type MailRow = {
  id: number;
  uid: number;
  thread_id: string;
  message_id: string | null;
  refs: string;
  from_name: string;
  from_address: string;
  people: string;
  subject: string;
  text: string;
  html: Uint8Array | null;
  attachments: string;
  at: number;
  outgoing: number;
  seen: number;
  in_inbox: number;
  unsaved_seen: number;
  unsaved_inbox: number;
};

const toMail = (r: MailRow): MailMessage => ({
  id: String(r.id),
  from: { name: r.from_name, address: r.from_address },
  ...(JSON.parse(r.people) as Pick<MailMessage, "to" | "cc" | "replyTo">),
  subject: r.subject,
  at: r.at,
  text: r.text,
  html: r.html && gunzipSync(r.html).toString(),
  attachments: JSON.parse(r.attachments) as MailMessage["attachments"],
  outgoing: r.outgoing === 1,
  seen: r.seen === 1,
});

const toFlags = (r: Pick<MailRow, "uid" | "seen" | "in_inbox">): MailFlags => ({
  uid: r.uid,
  seen: r.seen === 1,
  inInbox: r.in_inbox === 1,
});

const subjectOf = (threadId: string): string => `mail:${threadId}`;

// --- Copying from Gmail ---

export type Cursor = Readonly<{ uidValidity: string; lastUid: number }>;

export function cursorOf(db: Db, userId: string): Cursor | null {
  const row = db.prepare("SELECT uid_validity, last_uid FROM mail_cursors WHERE user_id = ?").get(userId) as
    | { uid_validity: string; last_uid: number }
    | undefined;
  return row ? { uidValidity: row.uid_validity, lastUid: row.last_uid } : null;
}

/** Forgets the copy, because Gmail renumbered everything or there is none yet. Inbox items stay. */
export function startCopy(db: Db, userId: string, uidValidity: string): void {
  transaction(db, () => {
    db.prepare("DELETE FROM mail_messages WHERE user_id = ?").run(userId);
    db.prepare("INSERT OR REPLACE INTO mail_cursors (user_id, uid_validity, last_uid) VALUES (?, ?, 0)").run(
      userId,
      uidValidity,
    );
  });
}

/** Stores a batch and moves the cursor past it. Mail that needs the user goes into their inbox. */
export function addMail(db: Db, live: Broadcaster, userId: string, batch: readonly IncomingMail[], lastUid: number) {
  const recorded = transaction(db, () => {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO mail_messages (user_id, uid, thread_id, message_id, refs, from_name, from_address, people,
         subject, text, html, attachments, at, outgoing, seen, in_inbox)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const added = batch.filter((m) => {
      const { changes } = insert.run(
        userId,
        m.uid,
        m.threadId,
        m.messageId,
        m.references,
        m.from.name,
        m.from.address,
        JSON.stringify({ to: m.to, cc: m.cc, replyTo: m.replyTo }),
        m.subject,
        m.text,
        m.html && gzipSync(m.html),
        JSON.stringify(m.attachments),
        m.at,
        Number(m.outgoing),
        Number(m.seen),
        Number(m.inInbox),
      );
      return changes > 0;
    });
    db.prepare("UPDATE mail_cursors SET last_uid = MAX(last_uid, ?) WHERE user_id = ?").run(lastUid, userId);
    if (!added.length) return [];
    const now = Date.now();
    return [
      ...added
        .filter((m) => needsAttention(m, now))
        .map((m) => {
          const cause = {
            kind: "email" as const,
            mailThreadId: m.threadId,
            from: nameOf(m.from),
            subject: m.subject,
            preview: previewOf(m.text),
          };
          return deliver(db, { userId, subject: subjectOf(m.threadId), at: m.at, about: { cause } });
        }),
      recordChange(db, userId, added.map((m) => m.threadId)),
    ];
  });
  recorded.forEach((r) => live.broadcast(r));
}

const recordChange = (db: Db, userId: string, threadIds: readonly string[]): Recorded =>
  recordEvent(db, { type: "mail.changed", threadIds: [...new Set(threadIds)] }, [userId]);

/** Uids of messages in conversations still open in the inbox; these are checked most often. */
export function openMailUids(db: Db, userId: string): number[] {
  const threads = openItems(db, userId).flatMap((i) => (i.cause.kind === "email" ? [i.cause.mailThreadId] : []));
  const rows = db
    .prepare("SELECT uid FROM mail_messages WHERE user_id = ? AND thread_id IN (SELECT value FROM json_each(?))")
    .all(userId, JSON.stringify(threads)) as { uid: number }[];
  return rows.map((r) => r.uid);
}

export function allMailUids(db: Db, userId: string): number[] {
  const rows = db.prepare("SELECT uid FROM mail_messages WHERE user_id = ?").all(userId) as { uid: number }[];
  return rows.map((r) => r.uid);
}

/** Applies what Gmail now says about `uids`. Those it no longer has were deleted there, so they go here too. */
export function applyFlags(
  db: Db,
  live: Broadcaster,
  userId: string,
  uids: readonly number[],
  latest: readonly MailFlags[],
): void {
  const now = new Map(latest.map((f) => [f.uid, f]));
  const recorded = transaction(db, () => {
    const known = db
      .prepare(
        `SELECT uid, thread_id, seen, in_inbox, unsaved_seen, unsaved_inbox FROM mail_messages
         WHERE user_id = ? AND uid IN (SELECT value FROM json_each(?))`,
      )
      .all(userId, JSON.stringify(uids)) as Omit<MailRow, "id">[];
    const changed = known.flatMap((r) => {
      const f = now.get(r.uid);
      if (!f) return [{ ...r, gone: true }];
      // What the user did here wins until Gmail has been told.
      const seen = r.unsaved_seen ? r.seen : Number(f.seen);
      const in_inbox = r.unsaved_inbox ? r.in_inbox : Number(f.inInbox);
      return seen === r.seen && in_inbox === r.in_inbox ? [] : [{ ...r, seen, in_inbox, gone: false }];
    });
    const threads = [...new Set(changed.map((r) => r.thread_id))];
    const before = new Map(threads.map((t) => [t, threadFlags(db, userId, t)]));
    for (const { uid, seen, in_inbox, gone } of changed) {
      if (gone) db.prepare("DELETE FROM mail_messages WHERE user_id = ? AND uid = ?").run(userId, uid);
      else {
        db.prepare("UPDATE mail_messages SET seen = ?, in_inbox = ? WHERE user_id = ? AND uid = ?").run(
          seen,
          in_inbox,
          userId,
          uid,
        );
      }
    }
    if (!threads.length) return [];
    const items = threads.flatMap((t) => {
      const item = itemAbout(db, userId, subjectOf(t));
      if (!item || item.state === "done") return [];
      const state = stateAfterGmail(item.state, before.get(t)!, threadFlags(db, userId, t));
      return state === item.state ? [] : [setItemState(db, userId, item, state).recorded];
    });
    return [...items, recordChange(db, userId, threads)];
  });
  recorded.forEach((r) => live.broadcast(r));
}

function threadFlags(db: Db, userId: string, threadId: string): MailFlags[] {
  const rows = db
    .prepare("SELECT uid, seen, in_inbox FROM mail_messages WHERE user_id = ? AND thread_id = ?")
    .all(userId, threadId) as Pick<MailRow, "uid" | "seen" | "in_inbox">[];
  return rows.map(toFlags);
}

// --- Telling Gmail ---

/**
 * Changes a conversation here, to be passed on to Gmail. Reading and archiving
 * cover all of it; undoing them touches only the latest message received, which
 * is all Gmail needs to show the conversation as unread or back in the inbox.
 */
function changeThread(
  db: Db,
  userId: string,
  threadId: string,
  { seen, inInbox }: { seen?: boolean; inInbox?: boolean },
): Recorded | null {
  const latest = `AND id = (SELECT id FROM mail_messages WHERE user_id = ? AND thread_id = ? AND outgoing = 0
    ORDER BY at DESC, id DESC LIMIT 1)`;
  const set = (column: "seen" | "in_inbox", unsaved: string, value: boolean, everything: boolean): number =>
    Number(
      db
        .prepare(
          `UPDATE mail_messages SET ${column} = ?, ${unsaved} = 1
           WHERE user_id = ? AND thread_id = ? AND ${column} != ? ${everything ? "" : latest}`,
        )
        .run(Number(value), userId, threadId, Number(value), ...(everything ? [] : [userId, threadId])).changes,
    );
  const changes =
    (seen === undefined ? 0 : set("seen", "unsaved_seen", seen, seen)) +
    (inInbox === undefined ? 0 : set("in_inbox", "unsaved_inbox", inInbox, !inInbox));
  return changes ? recordChange(db, userId, [threadId]) : null;
}

export function markThreadSeen(db: Db, live: Broadcaster, userId: string, threadId: string): void {
  const recorded = transaction(db, () => changeThread(db, userId, threadId, { seen: true }));
  if (recorded) live.broadcast(recorded);
}

/** Carries a change to an inbox item over to its email. */
export function followInbox(db: Db, live: Broadcaster, userId: string, before: InboxItem, after: InboxItem): void {
  if (after.cause.kind !== "email") return;
  const { mailThreadId } = after.cause;
  const change = gmailAfterState(before.state, after.state);
  const recorded = transaction(db, () => changeThread(db, userId, mailThreadId, change));
  if (recorded) live.broadcast(recorded);
}

/** Messages Gmail has to be told about, for each thing that can change. */
export function unsavedMail(db: Db, userId: string) {
  const uids = (column: "seen" | "in_inbox", unsaved: string, value: number): number[] =>
    (
      db.prepare(`SELECT uid FROM mail_messages WHERE user_id = ? AND ${unsaved} AND ${column} = ?`).all(userId, value) as {
        uid: number;
      }[]
    ).map((r) => r.uid);
  return ([true, false] as const).flatMap((on) => [
    { change: "seen" as const, on, uids: uids("seen", "unsaved_seen", Number(on)) },
    { change: "inbox" as const, on, uids: uids("in_inbox", "unsaved_inbox", Number(on)) },
  ]).filter((c) => c.uids.length > 0);
}

/** Gmail has it now. Anything the user changed again meanwhile stays unsaved. */
export function markSaved(db: Db, userId: string, { change, on, uids }: ReturnType<typeof unsavedMail>[number]): void {
  const [column, unsaved] = change === "seen" ? ["seen", "unsaved_seen"] : ["in_inbox", "unsaved_inbox"];
  db.prepare(
    `UPDATE mail_messages SET ${unsaved} = 0
     WHERE user_id = ? AND ${column} = ? AND uid IN (SELECT value FROM json_each(?))`,
  ).run(userId, Number(on), JSON.stringify(uids));
}

// --- Reading ---

export function threadMessages(db: Db, userId: string, threadId: string): MailMessage[] {
  const rows = db
    .prepare("SELECT * FROM mail_messages WHERE user_id = ? AND thread_id = ? ORDER BY at, id")
    .all(userId, threadId) as MailRow[];
  return rows.map(toMail);
}

/** What answering or downloading from a message needs. */
export function mailSource(db: Db, userId: string, id: string) {
  const row = db.prepare("SELECT * FROM mail_messages WHERE user_id = ? AND id = ?").get(userId, id) as
    | MailRow
    | undefined;
  return row ? { uid: row.uid, messageId: row.message_id, references: row.refs } : null;
}

/** The name the user signs their email with, going by what they last sent. */
export function senderName(db: Db, userId: string): string {
  const row = db
    .prepare("SELECT from_name FROM mail_messages WHERE user_id = ? AND outgoing = 1 AND from_name != '' ORDER BY at DESC LIMIT 1")
    .get(userId) as { from_name: string } | undefined;
  return row?.from_name ?? "";
}

type ThreadRow = Pick<MailRow, "thread_id" | "from_name" | "from_address" | "subject" | "text" | "at" | "people"> & {
  outgoing: number;
  count: number;
  unread: number;
};

function toThread(r: ThreadRow): MailThread {
  const { to } = JSON.parse(r.people) as Pick<MailMessage, "to">;
  return {
    id: r.thread_id,
    from: r.outgoing ? `To ${to.map(nameOf).join(", ")}` : nameOf({ name: r.from_name, address: r.from_address }),
    subject: r.subject,
    preview: previewOf(r.text),
    at: r.at,
    count: r.count,
    unread: r.unread > 0,
  };
}

/** Each conversation's latest message, newest first. */
const LATEST = `
  SELECT m.thread_id, m.from_name, m.from_address, m.people, m.subject, substr(m.text, 1, 2000) AS text, m.at, m.outgoing,
    t.count, t.unread
  FROM (SELECT thread_id, COUNT(*) AS count, SUM(seen = 0 AND outgoing = 0) AS unread, MAX(at) AS last
        FROM mail_messages WHERE user_id = ? GROUP BY thread_id) t
  JOIN mail_messages m ON m.id = (
    SELECT id FROM mail_messages WHERE user_id = ? AND thread_id = t.thread_id ORDER BY at DESC, id DESC LIMIT 1)`;

export function listThreads(db: Db, userId: string, before: number, count: number): MailThread[] {
  const rows = db
    .prepare(`${LATEST} WHERE t.last < ? ORDER BY t.last DESC LIMIT ?`)
    .all(userId, userId, before, count) as ThreadRow[];
  return rows.map(toThread);
}

export function searchThreads(db: Db, userId: string, query: string): MailThread[] {
  const rows = db
    .prepare(
      `${LATEST} WHERE t.thread_id IN (
         SELECT thread_id FROM mail_messages
         WHERE user_id = ? AND id IN (SELECT rowid FROM mail_search WHERE mail_search MATCH ?))
       ORDER BY t.last DESC LIMIT 20`,
    )
    .all(userId, userId, userId, query) as ThreadRow[];
  return rows.map(toThread);
}

// --- Sending ---

/** Claims a send, or says what became of the earlier attempt with the same id. */
export function claimSend(db: Db, userId: string, clientId: string): "claimed" | "sending" | "sent" {
  const { changes } = db
    .prepare("INSERT OR IGNORE INTO mail_sends (user_id, client_id, state, created_at) VALUES (?, ?, 'sending', ?)")
    .run(userId, clientId, Date.now());
  if (changes) return "claimed";
  return (
    db.prepare("SELECT state FROM mail_sends WHERE user_id = ? AND client_id = ?").get(userId, clientId) as {
      state: "sending" | "sent";
    }
  ).state;
}

export function settleSend(db: Db, userId: string, clientId: string, sent: boolean): void {
  if (sent) db.prepare("UPDATE mail_sends SET state = 'sent' WHERE user_id = ? AND client_id = ?").run(userId, clientId);
  else db.prepare("DELETE FROM mail_sends WHERE user_id = ? AND client_id = ?").run(userId, clientId);
}
