/**
 * Sync slice: the event log and live delivery.
 *
 * Writers call `recordEvent` inside their write transaction, then broadcast
 * the returned frame after commit. A connecting client passes the last seq it
 * applied and first receives everything after it, then live frames.
 */
import { ServerEvent, type SyncFrame } from "@kaisha/protocol";
import type { WebSocket } from "ws";
import type { Db } from "./db";

export interface Broadcaster {
  broadcast(frame: SyncFrame): void;
}

/** Larger gaps are cheaper to serve as a fresh snapshot. */
export const MAX_BACKLOG = 1000;

export function recordEvent(db: Db, event: ServerEvent): SyncFrame {
  const { seq } = db
    .prepare("INSERT INTO events (event, created_at) VALUES (?, ?) RETURNING seq")
    .get(JSON.stringify(event), Date.now()) as { seq: number };
  return { type: "event", seq, event };
}

export function currentSeq(db: Db): number {
  const row = db.prepare("SELECT MAX(seq) AS seq FROM events").get() as { seq: number | null };
  return row.seq ?? 0;
}

/** Frames after `after`, or a reset when the gap is too large or the cursor is from the future. */
export function backlog(db: Db, after: number): readonly SyncFrame[] {
  if (after > currentSeq(db)) return [{ type: "reset" }];
  const rows = db
    .prepare("SELECT seq, event FROM events WHERE seq > ? ORDER BY seq LIMIT ?")
    .all(after, MAX_BACKLOG + 1) as { seq: number; event: string }[];
  if (rows.length > MAX_BACKLOG) return [{ type: "reset" }];
  return rows.map((r) => ({ type: "event", seq: r.seq, event: ServerEvent.parse(JSON.parse(r.event)) }));
}

/** Fans frames out to every connected socket. */
export class Hub implements Broadcaster {
  private readonly sockets = new Set<WebSocket>();

  /**
   * Sends the backlog then subscribes the socket. Both happen synchronously,
   * so no write (which runs on a later tick) can slip between them.
   */
  accept(db: Db, ws: WebSocket, after: number | null): void {
    const frames = after === null ? [] : backlog(db, after);
    for (const frame of frames) ws.send(JSON.stringify(frame));
    if (frames.some((f) => f.type === "reset")) {
      ws.close(4000, "reset");
      return;
    }
    this.sockets.add(ws);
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

  broadcast(frame: SyncFrame): void {
    const data = JSON.stringify(frame);
    for (const ws of this.sockets) {
      if (ws.readyState === ws.OPEN) ws.send(data);
    }
  }
}
