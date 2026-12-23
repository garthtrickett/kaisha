/** Inbox slice: everything that needs someone, in one list. Other slices put things in with `deliver`. */
import { UpdateInboxRequest, type CodeInboxItem, type EmailInboxItem, type InboxItem, type MainInboxItem, type ResourceInboxItem, type SupportInboxItem, type TeamInboxItem } from "@kaisha/protocol";
import { Hono } from "hono";
import type { AuthedEnv } from "./auth";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId } from "./id";
import { recordEvent, type Broadcaster, type Recorded } from "./sync";

/** New activity for someone. The same subject again updates and reopens the same item. */
export type InboxEntry = Readonly<{ userId: string; subject: string; at?: number; about: About }>;

type Common = "id" | "version" | "state" | "at";
type About = Omit<TeamInboxItem, Common> | Omit<ResourceInboxItem, Common> | Omit<EmailInboxItem, Common> | Omit<SupportInboxItem, Common> | Omit<CodeInboxItem, Common> | Omit<MainInboxItem, Common>;

/** Plenty to work through. Older ones come back into view, on the next load, as these are done. */
const MAX_OPEN = 200;

type ItemRow = {
  id: string;
  version: number;
  state: InboxItem["state"];
  at: number;
  about: string;
};
const toItem = (r: ItemRow): InboxItem => ({
  id: r.id,
  version: r.version,
  state: r.state,
  at: r.at,
  ...(JSON.parse(r.about) as About),
});

/** Call inside the transaction that wrote the activity, then broadcast the result after commit. */
export function deliver(db: Db, entry: InboxEntry): Recorded {
  const row = db
    .prepare(
      `INSERT INTO inbox_items (id, user_id, subject, state, at, about) VALUES (?, ?, ?, 'unread', ?, ?)
       ON CONFLICT (user_id, subject) DO UPDATE SET
         version = version + 1, state = 'unread', at = MAX(excluded.at, at + 1), about = excluded.about
       RETURNING *`,
    )
    .get(newId(), entry.userId, entry.subject, entry.at ?? Date.now(), JSON.stringify(entry.about)) as ItemRow;
  return recordEvent(db, { type: "inbox.updated", item: toItem(row) }, [entry.userId]);
}

/** What the user hasn't finished with, newest first. */
export function openItems(db: Db, userId: string): InboxItem[] {
  const rows = db
    .prepare("SELECT * FROM inbox_items WHERE user_id = ? AND state != 'done' ORDER BY at DESC LIMIT ?")
    .all(userId, MAX_OPEN) as ItemRow[];
  return rows.map(toItem);
}

export function itemAbout(db: Db, userId: string, subject: string): InboxItem | null {
  const row = db.prepare("SELECT * FROM inbox_items WHERE user_id = ? AND subject = ?").get(userId, subject) as
    | ItemRow
    | undefined;
  return row ? toItem(row) : null;
}

/** Call inside a transaction, then broadcast the result after commit. */
export function setItemState(db: Db, userId: string, before: InboxItem, state: InboxItem["state"]) {
  const item: InboxItem = { ...before, state, version: before.version + 1 };
  db.prepare("UPDATE inbox_items SET state = ?, version = ? WHERE id = ?").run(item.state, item.version, item.id);
  return { item, recorded: recordEvent(db, { type: "inbox.updated", item }, [userId]) };
}

/** Takes a subject out of everyone's inbox, until something new happens. Call inside a transaction. */
export function finishForAll(db: Db, subject: string): Recorded[] {
  const rows = db.prepare("SELECT * FROM inbox_items WHERE subject = ? AND state != 'done'").all(subject) as (ItemRow & { user_id: string })[];
  return rows.map((r) => setItemState(db, r.user_id, toItem(r), "done").recorded);
}

export interface InboxDeps {
  db: Db;
  live: Broadcaster;
  /** Called after someone changes one of their items. */
  onChange: (userId: string, before: InboxItem, after: InboxItem) => void;
}

export function inboxRoutes({ db, live, onChange }: InboxDeps) {
  return new Hono<AuthedEnv>().patch("/:id", async (c) => {
    const { state, at } = await parseBody(c, UpdateInboxRequest);
    const me = c.get("user").id;
    const row = db.prepare("SELECT * FROM inbox_items WHERE id = ? AND user_id = ?").get(c.req.param("id"), me) as
      | ItemRow
      | undefined;
    if (!row) throw new HttpError(404, "Inbox item not found");
    const before = toItem(row);
    if (before.at !== at || before.state === state) return c.json({ item: before });
    const { item, recorded } = transaction(db, () => setItemState(db, me, before, state));
    live.broadcast(recorded);
    onChange(me, before, item);
    return c.json({ item });
  });
}
