/**
 * Calls slice: talking in a channel or a direct conversation. LiveKit carries the sound (`voice.ts`).
 *
 * While a call is on we keep asking LiveKit who is there, so someone whose browser closed counts as
 * gone. A call is also a message in its conversation, which is how people hear of it and what's left
 * of it afterwards.
 */
import type { Call, JoinCallResponse } from "@kaisha/protocol";
import { Hono } from "hono";
import { activeUsers, getUser, type AuthedEnv } from "./auth";
import { changeStoredMessage, channelFor, postMessage, type PostDeps, type StoredChannel } from "./chat";
import { transaction, type Db } from "./db";
import { HttpError } from "./http";
import { newId } from "./id";
import { recordEvent } from "./sync";
import type { Voice } from "./voice";

// --- Pure rules ---

/** How often we ask who is there. */
export const CHECK_MS = 2000;
/** How long someone's phone rings. */
export const RING_MS = 60_000;
/** How long someone may take to connect, or to come back after their connection dropped. */
export const CONNECT_MS = 20_000;

/** `here` is who's connected or about to be. */
export function isOver(call: Call, here: readonly string[], isDirect: boolean, now: number): boolean {
  if (here.length === 0) return true;
  if (!isDirect || here.length > 1) return false;
  // Between two people, one hanging up ends it.
  return call.joined.length > 1 || now - call.startedAt >= RING_MS;
}

export const STARTED = "📞 Started a call";
export const MISSED = "📞 Missed call";

export function summary({ joined, startedAt }: Call, isDirect: boolean, now: number): string {
  if (isDirect && joined.length < 2) return MISSED;
  const minutes = Math.round((now - startedAt) / 60_000);
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  return `📞 Call, ${minutes < 1 ? "under a minute" : [h && `${h} h`, m && `${m} min`].filter(Boolean).join(" ")}`;
}

// --- Storage ---

type Row = { id: string; channel_id: string; message_id: string; started_by: string; version: number; started_at: number; ended_at: number | null; present: string; joined: string };
type Stored = Call & { messageId: string };
const toStored = (r: Row): Stored => ({
  id: r.id,
  version: r.version,
  channelId: r.channel_id,
  startedBy: r.started_by,
  startedAt: r.started_at,
  present: JSON.parse(r.present) as string[],
  joined: JSON.parse(r.joined) as string[],
  endedAt: r.ended_at,
  messageId: r.message_id,
});
const toCall = ({ messageId: _, ...call }: Stored): Call => call;

const openCalls = (db: Db): Stored[] => (db.prepare("SELECT * FROM calls WHERE ended_at IS NULL ORDER BY id").all() as Row[]).map(toStored);
const openCallIn = (db: Db, channelId: string): Stored | null => openCalls(db).find((c) => c.channelId === channelId) ?? null;
function getCall(db: Db, id: string): Stored | null {
  const row = db.prepare("SELECT * FROM calls WHERE id = ?").get(id) as Row | undefined;
  return row ? toStored(row) : null;
}

export interface CallDeps extends PostDeps {
  /** Null where nobody can be called. */
  voice: Voice | null;
}

export function createCalls(deps: CallDeps) {
  const { db, live, notify, voice } = deps;
  /** Who we're waiting for in a call, and until when. */
  const awaited = new Map<string, Map<string, number>>();
  let timer: NodeJS.Timeout | null = null;

  const waitFor = (callId: string, userId: string) =>
    awaited.set(callId, (awaited.get(callId) ?? new Map<string, number>()).set(userId, Date.now() + CONNECT_MS));

  const audienceOf = (call: Call): StoredChannel => channelFor(db, call.channelId, call.startedBy)!;

  /** Writes something about a call and tells whoever can see it. */
  function change(id: string, { members }: StoredChannel, write: () => void): Stored {
    const { call, recorded } = transaction(db, () => {
      write();
      const call = getCall(db, id)!;
      return { call, recorded: recordEvent(db, { type: "call.changed", call: toCall(call) }, members) };
    });
    live.broadcast(recorded);
    return call;
  }

  /** Calls have a notification of their own, so nothing else said there replaces one that's ringing. */
  const tagOf = (channel: StoredChannel) => `call:${channel.id}`;

  /** Stops the ringing on every device of whoever was called. */
  function stopRinging(call: Call, channel: StoredChannel, body: string): void {
    const called = channel.watchers.filter((id) => id !== call.startedBy);
    notify(called, { title: getUser(db, call.startedBy)!.name, body, url: `/#/c/${channel.id}`, tag: tagOf(channel), call: { id: call.id, state: "over" } });
  }

  function start(id: string, channel: StoredChannel, userId: string): Stored {
    const isDirect = channel.kind === "dm";
    const message = postMessage(deps, channel, getUser(db, userId)!, { body: STARTED, clientId: `call:${id}`, ...(isDirect && { notifyAs: { tag: tagOf(channel), call: { id, state: "ringing" } } }) });
    return change(id, channel, () =>
      db.prepare("INSERT INTO calls (id, channel_id, message_id, started_by, started_at) VALUES (?, ?, ?, ?, ?)").run(id, channel.id, message.id, userId, message.createdAt),
    );
  }

  /** `by` is whoever hung up, if someone did. */
  function end(call: Stored, by?: string): void {
    const channel = audienceOf(call);
    const now = Date.now();
    const isDirect = channel.kind === "dm";
    const body = summary(call, isDirect, now);
    // The call comes last: if we stop halfway, it's still open and gets ended again.
    changeStoredMessage(db, live, call.messageId, () =>
      db.prepare("UPDATE messages SET body = ? WHERE id = ? AND deleted_at IS NULL").run(body, call.messageId),
    );
    change(call.id, channel, () => db.prepare("UPDATE calls SET ended_at = ?, present = '[]', version = version + 1 WHERE id = ?").run(now, call.id));
    awaited.delete(call.id);
    if (body === MISSED) {
      stopRinging(call, channel, body);
      // Whoever turned it down knows.
      const missedBy = channel.watchers.filter((id) => id !== call.startedBy && id !== by);
      notify(missedBy, { title: getUser(db, call.startedBy)!.name, body, url: `/#/c/${channel.id}`, tag: channel.id });
    }
    voice?.end(call.id).catch((err: unknown) => console.error("Could not close a call's room:", err));
  }

  /** Takes in who is connected now. We don't wait for whoever hung up. */
  function settle(callId: string, connected: readonly string[], hungUp?: string): void {
    const call = getCall(db, callId);
    if (!call || call.endedAt !== null) return;
    const now = Date.now();
    for (const id of call.present) if (!connected.includes(id)) waitFor(callId, id);
    const waiting = awaited.get(callId);
    for (const id of [...connected, ...(hungUp ? [hungUp] : [])]) waiting?.delete(id);
    const present = [...connected].sort();
    const next: Stored = { ...call, present, joined: [...new Set([...call.joined, ...connected])] };
    if (present.join() !== call.present.join()) {
      change(callId, audienceOf(call), () =>
        db.prepare("UPDATE calls SET present = ?, joined = ?, version = version + 1 WHERE id = ?").run(JSON.stringify(next.present), JSON.stringify(next.joined), callId),
      );
    }
    if (audienceOf(call).kind === "dm" && call.joined.length < 2 && next.joined.length > 1) stopRinging(call, audienceOf(call), "Answered");
    const here = [...present, ...[...(waiting ?? [])].filter(([, until]) => until > now).map(([id]) => id)];
    if (isOver(next, here, audienceOf(call).kind === "dm", now)) end(next);
  }

  async function check(): Promise<void> {
    const allowed = new Set(activeUsers(db).map((u) => u.id));
    for (const { id } of openCalls(db)) {
      const connected = await voice!.present(id).catch((err: unknown) => {
        console.error("Could not ask who is in a call:", err);
        return []; // nobody can talk while it's down either
      });
      // Whoever was removed from the team doesn't get to listen on.
      const strangers = connected.filter((userId) => !allowed.has(userId));
      for (const userId of strangers) await voice!.remove(id, userId);
      settle(id, connected.filter((userId) => allowed.has(userId)));
    }
  }

  function keepChecking(): void {
    if (timer || !openCalls(db).length) return;
    timer = setTimeout(() => {
      check()
        .catch((err: unknown) => console.error("Could not check on calls:", err))
        .finally(() => {
          timer = null;
          keepChecking();
        });
    }, CHECK_MS);
    timer.unref();
  }

  // Calls go on while the server restarts, so nobody counts as gone straight away.
  for (const call of openCalls(db)) {
    if (!voice) end(call);
    else for (const id of [...call.present, call.startedBy]) waitFor(call.id, id);
  }
  keepChecking();

  /** The calls going on that someone can see, or null where there are none to be had. */
  const listFor = (userId: string): Call[] | null => voice && openCalls(db).filter((c) => channelFor(db, c.channelId, userId)).map(toCall);

  const routes = new Hono<AuthedEnv>()
    .post("/channels/:id/call", async (c) => {
      const me = c.get("user").id;
      const channel = channelFor(db, c.req.param("id"), me);
      if (!channel) throw new HttpError(404, "Channel not found");
      if (channel.kind === "issue") throw new HttpError(400, "Calls are for channels and direct conversations");
      if (!voice) throw new HttpError(501, "Calls aren't set up on this server");
      for (let id = openCallIn(db, channel.id)?.id ?? newId(); ; ) {
        const token = await voice.admit(id, me).catch((err: unknown) => {
          console.error("Could not open a call:", err);
          throw new HttpError(502, "Calls aren't working right now. Try again in a minute.");
        });
        const call = openCallIn(db, channel.id) ?? start(id, channel, me);
        if (call.id === id) {
          waitFor(id, me);
          keepChecking();
          return c.json<JoinCallResponse>({ call: toCall(call), url: voice.url, token });
        }
        id = call.id; // someone else was quicker
      }
    })

    .post("/calls/:id/leave", async (c) => {
      const me = c.get("user").id;
      const found = getCall(db, c.req.param("id"));
      const channel = found && channelFor(db, found.channelId, me);
      if (!channel) throw new HttpError(404, "Call not found");
      if (channel.kind !== "dm") await voice?.remove(found.id, me).catch((err: unknown) => console.error("Could not take someone out of a call:", err));
      const call = getCall(db, found.id)!;
      if (call.endedAt !== null) return c.json({ ok: true });
      if (channel.kind === "dm") end(call, me);
      else settle(call.id, call.present.filter((id) => id !== me), me);
      return c.json({ ok: true });
    });

  return { listFor, routes };
}
export type Calls = ReturnType<typeof createCalls>;
