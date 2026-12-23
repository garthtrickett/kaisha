/**
 * Sync slice: the event log and live delivery.
 *
 * Writers call `recordEvent` inside their write transaction, then broadcast
 * the result after commit. A connecting client passes the last seq it applied
 * and first receives everything after it, then live frames. Events with an
 * audience reach only those users, so a client's seqs can have holes.
 */
import { ServerEvent, type SyncFrame } from "@kaisha/protocol";
import type { WebSocket } from "ws";
import type { Viewer } from "./auth";
import type { Db } from "./db";

/** User ids allowed to see an event; null means everyone. */
export type Audience = readonly string[] | null;

export type Recorded = Readonly<{ frame: SyncFrame; audience: Audience }>;

export interface Broadcaster {
  broadcast(recorded: Recorded): void;
  /** Ends someone's live connections, because what they may see has changed. */
  disconnect(userId: string): void;
}

/** Agents without access to support see no sign of it. */
export const canSee = (viewer: Pick<Viewer, "support">, event: ServerEvent): boolean => {
  if (viewer.support !== "none") return true;
  switch (event.type) {
    case "company.saved":
    case "contact.saved":
    case "conversation.saved":
    case "support.message":
      return false;
    case "inbox.updated":
      return event.item.cause.kind !== "support";
    default:
      return true;
  }
};

/** Larger gaps are cheaper to serve as a fresh snapshot. */
export const MAX_BACKLOG = 1000;

export function recordEvent(db: Db, event: ServerEvent, audience: Audience = null): Recorded {
  const { seq } = db
    .prepare("INSERT INTO events (event, audience, created_at) VALUES (?, ?, ?) RETURNING seq")
    .get(JSON.stringify(event), audience && JSON.stringify(audience), Date.now()) as { seq: number };
  return { frame: { type: "event", seq, event }, audience };
}

export function currentSeq(db: Db): number {
  const row = db.prepare("SELECT MAX(seq) AS seq FROM events").get() as { seq: number | null };
  return row.seq ?? 0;
}

/**
 * Frames after `after` that this user may see. A reset when the gap is too
 * large, the cursor is from the future, or an old event no longer parses.
 */
export function backlog(db: Db, after: number, viewer: Viewer): readonly SyncFrame[] {
  const reset: readonly SyncFrame[] = [{ type: "reset" }];
  if (after > currentSeq(db)) return reset;
  const rows = db
    .prepare(
      `SELECT seq, event FROM events
       WHERE seq > ? AND (audience IS NULL OR EXISTS (SELECT 1 FROM json_each(audience) WHERE value = ?))
       ORDER BY seq LIMIT ?`,
    )
    .all(after, viewer.user.id, MAX_BACKLOG + 1) as { seq: number; event: string }[];
  if (rows.length > MAX_BACKLOG) return reset;
  const frames: SyncFrame[] = [];
  for (const r of rows) {
    const event = ServerEvent.safeParse(JSON.parse(r.event));
    if (!event.success) return reset;
    if (canSee(viewer, event.data)) frames.push({ type: "event", seq: r.seq, event: event.data });
  }
  return frames;
}

/** Fans frames out to the connected sockets allowed to see them. */
export class Hub implements Broadcaster {
  private readonly sockets = new Map<WebSocket, Viewer>();

  /**
   * Sends the backlog then subscribes the socket. Both happen synchronously,
   * so no write (which runs on a later tick) can slip between them.
   */
  accept(db: Db, ws: WebSocket, viewer: Viewer, after: number | null): void {
    const frames = after === null ? [] : backlog(db, after, viewer);
    for (const frame of frames) ws.send(JSON.stringify(frame));
    if (frames.some((f) => f.type === "reset")) {
      ws.close(4000, "reset");
      return;
    }
    this.sockets.set(ws, viewer);
    let alive = true;
    ws.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on("close", () => {
      clearInterval(ping);
      this.sockets.delete(ws);
    });
    ws.on("error", () => ws.terminate());
  }

  broadcast({ frame, audience }: Recorded): void {
    const data = JSON.stringify(frame);
    for (const [ws, viewer] of this.sockets) {
      if (ws.readyState !== ws.OPEN || (audience && !audience.includes(viewer.user.id))) continue;
      if (frame.type === "event" && !canSee(viewer, frame.event)) continue;
      ws.send(data);
    }
  }

  disconnect(userId: string): void {
    for (const [ws, viewer] of this.sockets) {
      if (viewer.user.id !== userId) continue;
      this.sockets.delete(ws); // at once: closing takes a round trip
      ws.close(4001, "access changed");
    }
  }
}
