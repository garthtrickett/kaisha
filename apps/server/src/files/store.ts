import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Attachment } from "@kaisha/protocol";
import type { Db } from "../db";

export type StoredFile = Attachment & Readonly<{ uploaderId: string; messageId: string | null }>;

type Row = Attachment & { uploader_id: string; message_id: string | null };

/** SQL: a file as the JSON of an `Attachment`. */
export const ATTACHMENT_JSON = "json_object('id', id, 'name', name, 'type', type, 'size', size, 'state', state, 'transcript', transcript)";

export function getFile(db: Db, id: string): StoredFile | null {
  const row = db.prepare("SELECT * FROM files WHERE id = ?").get(id) as Row | undefined;
  if (!row) return null;
  const { name, type, size, state, transcript } = row;
  return { id, name, type, size, state, transcript, uploaderId: row.uploader_id, messageId: row.message_id };
}

export const toAttachment = ({ id, name, type, size, state, transcript }: StoredFile): Attachment => ({ id, name, type, size, state, transcript });

export const pathOf = (dir: string, id: string): string => join(dir, id);

/** Which of `ids` this user can't attach: unknown, someone else's, or already used. */
export function unattachable(db: Db, ids: readonly string[], userId: string): readonly string[] {
  const find = db.prepare("SELECT 1 FROM files WHERE id = ? AND uploader_id = ? AND message_id IS NULL");
  return ids.filter((id) => !find.get(id, userId));
}

export function attachFiles(db: Db, ids: readonly string[], messageId: string): void {
  for (const id of ids) db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(messageId, id);
}

/** Call after the rows are gone for good; a rolled-back delete must not lose the file. */
export function removeFromDisk(dir: string, ids: readonly string[]): void {
  for (const id of ids) rmSync(pathOf(dir, id), { force: true });
}

/** Uploads that never made it into a message. Run at startup. */
export function deleteAbandonedFiles(db: Db, dir: string): void {
  const rows = db
    .prepare("DELETE FROM files WHERE message_id IS NULL AND created_at < ? RETURNING id")
    .all(Date.now() - 24 * 60 * 60_000) as { id: string }[];
  removeFromDisk(dir, rows.map((r) => r.id));
}
