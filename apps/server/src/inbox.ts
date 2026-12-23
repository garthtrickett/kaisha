/** Inbox slice: everything that needs someone, in one list. Other slices put things in with `deliver`. */
import { UpdateInboxRequest, type InboxItem } from "@kaisha/protocol";
import { Hono } from "hono";
import type { AuthedEnv } from "./auth";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId } from "./id";
import { recordEvent, type Broadcaster, type Recorded } from "./sync";

/** New activity for someone. The same subject again updates and reopens the same item. */
export type InboxEntry = Readonly<
  Pick<InboxItem, "actorId" | "channelId" | "threadId" | "cause"> & { userId: string; subject: string }
>;

/** Plenty to work through. Older ones come back into view, on the next load, as these are done. */
const MAX_OPEN = 200;

type ItemRow = {
  id: string;
  version: number;
  state: InboxItem["state"];
  at: number;
  actor_id: string;
  channel_id: string;
  thread_id: string | null;
  cause: string;
};
const toItem = (r: ItemRow): InboxItem => ({
  id: r.id,
  version: r.version,
  state: r.state,
  at: r.at,
  actorId: r.actor_id,
  channelId: r.channel_id,
  threadId: r.thread_id,
  cause: JSON.parse(r.cause) as InboxItem["cause"],
});

/** Call inside the transaction that wrote the activity, then broadcast the result after commit. */
export function deliver(db: Db, entry: InboxEntry): Recorded {
  const row = db
    .prepare(
      `INSERT INTO inbox_items (id, user_id, subject, state, at, actor_id, channel_id, thread_id, cause)
       VALUES (?, ?, ?, 'unread', ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, subject) DO UPDATE SET
         version = version + 1, state = 'unread', at = MAX(excluded.at, at + 1), actor_id = excluded.actor_id,
         thread_id = excluded.thread_id, cause = excluded.cause
       RETURNING *`,
    )
    .get(
      newId(),
      entry.userId,
      entry.subject,
      Date.now(),
      entry.actorId,
      entry.channelId,
      entry.threadId,
      JSON.stringify(entry.cause),
    ) as ItemRow;
  return recordEvent(db, { type: "inbox.updated", item: toItem(row) }, [entry.userId]);
}

/** What the user hasn't finished with, newest first. */
export function openItems(db: Db, userId: string): InboxItem[] {
  const rows = db
    .prepare("SELECT * FROM inbox_items WHERE user_id = ? AND state != 'done' ORDER BY at DESC LIMIT ?")
    .all(userId, MAX_OPEN) as ItemRow[];
  return rows.map(toItem);
}

export function inboxRoutes({ db, live }: { db: Db; live: Broadcaster }) {
  return new Hono<AuthedEnv>().patch("/:id", async (c) => {
    const { state, at } = await parseBody(c, UpdateInboxRequest);
    const me = c.get("user").id;
    const row = db.prepare("SELECT * FROM inbox_items WHERE id = ? AND user_id = ?").get(c.req.param("id"), me) as
      | ItemRow
      | undefined;
    if (!row) throw new HttpError(404, "Inbox item not found");
    const before = toItem(row);
    if (before.at !== at || before.state === state) return c.json({ item: before });
    const item: InboxItem = { ...before, state, version: before.version + 1 };
    const recorded = transaction(db, () => {
      db.prepare("UPDATE inbox_items SET state = ?, version = ? WHERE id = ?").run(item.state, item.version, item.id);
      return recordEvent(db, { type: "inbox.updated", item }, [me]);
    });
    live.broadcast(recorded);
    return c.json({ item });
  });
}
