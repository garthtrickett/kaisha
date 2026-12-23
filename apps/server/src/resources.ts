/** Resources slice: the team's documents, in Markdown. */
import { CreateResourceRequest, UpdateResourceRequest, lineNaming, namedInMarkdown, newlyNamed, type Resource, type User } from "@kaisha/protocol";
import { Hono } from "hono";
import { activeUsers, getUser, listUsers, type AuthedEnv } from "./auth";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId } from "./id";
import { deliver, finishForAll } from "./inbox";
import { withNames } from "./names";
import { excerpt, type Notify } from "./push";
import { recordEvent, type Broadcaster, type Recorded } from "./sync";

/** As stored: with the version that last changed its body. */
type Stored = Resource & Readonly<{ bodyVersion: number }>;

type Row = {
  id: string;
  version: number;
  title: string;
  body: string;
  body_version: number;
  creator_id: string;
  editor_id: string;
  created_at: number;
  updated_at: number;
};
const toStored = (r: Row): Stored => ({
  id: r.id,
  version: r.version,
  title: r.title,
  body: r.body,
  bodyVersion: r.body_version,
  creatorId: r.creator_id,
  editorId: r.editor_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toResource = ({ bodyVersion: _, ...resource }: Stored): Resource => resource;

function getStored(db: Db, id: string): Stored | null {
  const row = db.prepare("SELECT * FROM resources WHERE id = ?").get(id) as Row | undefined;
  return row ? toStored(row) : null;
}

export function getResource(db: Db, id: string): Resource | null {
  const stored = getStored(db, id);
  return stored && toResource(stored);
}

export const listResources = (db: Db): Resource[] =>
  (db.prepare("SELECT * FROM resources ORDER BY id").all() as Row[]).map((r) => toResource(toStored(r)));

/** Call inside a transaction. What it replaces goes from the log too: only the newest version matters. */
function forgetEvents(db: Db, id: string): void {
  db.prepare("DELETE FROM events WHERE json_extract(event, '$.type') = 'resource.saved' AND json_extract(event, '$.resource.id') = ?").run(id);
}

function save(db: Db, r: Stored): Recorded {
  db.prepare(
    `INSERT INTO resources (id, version, title, body, body_version, creator_id, editor_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET version = excluded.version, title = excluded.title, body = excluded.body,
       body_version = excluded.body_version, editor_id = excluded.editor_id, updated_at = excluded.updated_at`,
  ).run(r.id, r.version, r.title, r.body, r.bodyVersion, r.creatorId, r.editorId, r.createdAt, r.updatedAt);
  forgetEvents(db, r.id);
  return recordEvent(db, { type: "resource.saved", resource: toResource(r) });
}

/** Call inside the transaction that saves a new body. Remembers who it names, to tell them later. */
function rememberNamed(db: Db, before: string, { id, body, editorId }: Stored): void {
  const users = activeUsers(db);
  for (const userId of newlyNamed(before, body, users, editorId)) {
    db.prepare("INSERT INTO resource_mentions (resource_id, user_id, by_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(id, userId, editorId);
  }
  // A name can be there for a moment only, like "@bo" on the way to "@bob".
  const named = namedInMarkdown(body, users);
  for (const { userId } of toTell(db, id)) {
    if (!named.includes(userId)) db.prepare("DELETE FROM resource_mentions WHERE resource_id = ? AND user_id = ?").run(id, userId);
  }
}

const toTell = (db: Db, id: string) =>
  db.prepare("SELECT user_id AS userId, by_id AS byId FROM resource_mentions WHERE resource_id = ? AND told = 0").all(id) as { userId: string; byId: string }[];

/** Agents read what others write, so they can be talked into things: what people wrote is safe from them. */
export const mayRemove = (user: User, resource: Resource): boolean => user.agentOf === null || resource.creatorId === user.id;

/** Text is saved while it's being typed, so whoever is named hears of it once nothing has changed for this long. */
export const QUIET_MS = 60_000;

export function resourceRoutes({ db, live, notify }: { db: Db; live: Broadcaster; notify: Notify }) {
  const timers = new Map<string, NodeJS.Timeout>();

  function tellSoon(id: string): void {
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (toTell(db, id).length) timers.set(id, setTimeout(tellNamed, QUIET_MS, id).unref());
  }

  function tellNamed(id: string): void {
    timers.delete(id);
    const [resource, told] = [getStored(db, id), toTell(db, id)];
    if (!resource) return;
    const recorded = transaction(db, () => {
      db.prepare("UPDATE resource_mentions SET told = 1 WHERE resource_id = ?").run(id);
      return told.map(({ userId, byId }) => deliver(db, { userId, subject: id, about: { actorId: byId, cause: { kind: "resource", resourceId: id } } }));
    });
    recorded.forEach((r) => live.broadcast(r));
    for (const { userId, byId } of told) {
      const body = excerpt(withNames(db, lineNaming(resource.body, getUser(db, userId)!)));
      notify([userId], { title: `${getUser(db, byId)!.name} mentioned you in ${resource.title}`, body, url: `/#/resources/${id}`, tag: id });
    }
  }

  // Whoever was still to be told when the server stopped.
  const waiting = db.prepare("SELECT DISTINCT resource_id AS id FROM resource_mentions WHERE told = 0").all() as { id: string }[];
  for (const { id } of waiting) tellSoon(id);


  function need(id: string): Stored {
    const found = getStored(db, id);
    if (!found) throw new HttpError(404, "This resource doesn't exist any more");
    return found;
  }

  return new Hono<AuthedEnv>()
    .post("/", async (c) => {
      const { title, body } = await parseBody(c, CreateResourceRequest);
      const [me, now] = [c.get("user").id, Date.now()];
      const resource: Stored = { id: newId(), version: 1, title, body, bodyVersion: 1, creatorId: me, editorId: me, createdAt: now, updatedAt: now };
      const recorded = transaction(db, () => {
        const saved = save(db, resource);
        rememberNamed(db, "", resource);
        return saved;
      });
      live.broadcast(recorded);
      tellSoon(resource.id);
      return c.json({ resource: toResource(resource) }, 201);
    })

    .patch("/:id", async (c) => {
      const { title, text } = await parseBody(c, UpdateResourceRequest);
      const before = need(c.req.param("id"));
      const body = text?.body ?? before.body;
      const isNewBody = body !== before.body;
      if ((title ?? before.title) === before.title && !isNewBody) return c.json({ resource: toResource(before) });
      if (isNewBody && text!.basedOn < before.bodyVersion) {
        const who = listUsers(db).find((u) => u.id === before.editorId)?.name ?? "Someone";
        throw new HttpError(409, `${who} changed this in the meantime. Read it again before changing it.`);
      }
      const version = before.version + 1;
      const resource: Stored = {
        ...before,
        version,
        title: title ?? before.title,
        body,
        bodyVersion: isNewBody ? version : before.bodyVersion,
        editorId: c.get("user").id,
        updatedAt: Date.now(),
      };
      const recorded = transaction(db, () => {
        const saved = save(db, resource);
        if (isNewBody) rememberNamed(db, before.body, resource);
        return saved;
      });
      live.broadcast(recorded);
      if (isNewBody) tellSoon(resource.id);
      return c.json({ resource: toResource(resource) });
    })

    .delete("/:id", (c) => {
      const resource = getStored(db, c.req.param("id"));
      if (!resource) return c.json({ ok: true }); // retried
      if (!mayRemove(c.get("user"), resource)) throw new HttpError(403, "Agents can only delete resources they made. Ask a person to delete this one.");
      const recorded = transaction(db, () => {
        db.prepare("DELETE FROM resources WHERE id = ?").run(resource.id);
        forgetEvents(db, resource.id);
        return [recordEvent(db, { type: "resource.removed", resourceId: resource.id }), ...finishForAll(db, resource.id)];
      });
      recorded.forEach((r) => live.broadcast(r));
      return c.json({ ok: true });
    });
}
