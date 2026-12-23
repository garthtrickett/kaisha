import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Attachment } from "@kaisha/protocol";
import type { Db } from "../db";

/** Where a file was sent, or null while it wasn't. */
export type SentIn = Readonly<{ kind: "chat" | "support"; messageId: string }>;
export type StoredFile = Attachment & Readonly<{ uploaderId: string; sentIn: SentIn | null }>;

type Row = Attachment & { uploader_id: string; message_id: string | null; support_message_id: string | null };

/** SQL: a file as the JSON of an `Attachment`. */
export const ATTACHMENT_JSON = "json_object('id', id, 'name', name, 'type', type, 'size', size, 'state', state, 'transcript', transcript)";

export function getFile(db: Db, id: string): StoredFile | null {
  const row = db.prepare("SELECT * FROM files WHERE id = ?").get(id) as Row | undefined;
  if (!row) return null;
  const { name, type, size, state, transcript } = row;
  const sentIn: SentIn | null = row.message_id
    ? { kind: "chat", messageId: row.message_id }
    : row.support_message_id
      ? { kind: "support", messageId: row.support_message_id }
      : null;
  return { id, name, type, size, state, transcript, uploaderId: row.uploader_id, sentIn };
}

export const toAttachment = ({ id, name, type, size, state, transcript }: StoredFile): Attachment => ({ id, name, type, size, state, transcript });

export const pathOf = (dir: string, id: string): string => join(dir, id);

const UNSENT = "message_id IS NULL AND support_message_id IS NULL";

/** Which of `ids` this user or contact can't attach: unknown, someone else's, or already used. */
export function unattachable(db: Db, ids: readonly string[], uploaderId: string): readonly string[] {
  const find = db.prepare(`SELECT 1 FROM files WHERE id = ? AND uploader_id = ? AND ${UNSENT}`);
  return ids.filter((id) => !find.get(id, uploaderId));
}

export function attachFiles(db: Db, ids: readonly string[], { kind, messageId }: SentIn): void {
  const column = kind === "chat" ? "message_id" : "support_message_id";
  for (const id of ids) db.prepare(`UPDATE files SET ${column} = ? WHERE id = ?`).run(messageId, id);
}

/** How much someone has uploaded since then. */
export const uploadedSince = (db: Db, uploaderId: string, since: number): number =>
  (db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE uploader_id = ? AND created_at > ?").get(uploaderId, since) as { total: number }).total;

/** Call after the rows are gone for good; a rolled-back delete must not lose the file. */
export function removeFromDisk(dir: string, ids: readonly string[]): void {
  for (const id of ids) rmSync(pathOf(dir, id), { force: true });
}

/** Uploads that never made it into a message. Run at startup. */
export function deleteAbandonedFiles(db: Db, dir: string): void {
  const rows = db
    .prepare(`DELETE FROM files WHERE ${UNSENT} AND created_at < ? RETURNING id`)
    .all(Date.now() - 24 * 60 * 60_000) as { id: string }[];
  removeFromDisk(dir, rows.map((r) => r.id));
}
