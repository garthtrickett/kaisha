/** Attachments: uploaded first, then attached to a message when it's sent. */
import { createReadStream, createWriteStream, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { AttachmentResponse, MAX_FILE_BYTES, type Attachment } from "@kaisha/protocol";
import { Hono } from "hono";
import type { z } from "zod";
import type { AuthedEnv } from "../auth";
import type { Db } from "../db";
import { HttpError } from "../http";
import { newId } from "../id";
import { channelFor, getMessage } from "./queries";

/** Only these are shown inside the app; anything else (SVG, HTML) could run scripts, so it downloads. */
const INLINE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

type FileRow = Attachment & { uploader_id: string; message_id: string | null };

const pathOf = (dir: string, id: string) => join(dir, id);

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

export function fileRoutes({ db, filesDir }: { db: Db; filesDir: string }) {
  mkdirSync(filesDir, { recursive: true });

  return new Hono<AuthedEnv>()
    .post("/", async (c) => {
      const body = c.req.raw.body;
      if (!body) throw new HttpError(400, "Empty file");
      const id = newId();
      const path = pathOf(filesDir, id);
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _enc, done) {
          size += chunk.length;
          done(size > MAX_FILE_BYTES ? new HttpError(413, "Files can be up to 25 MB") : null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(body as NodeWebStream), limit, createWriteStream(path));
        if (size === 0) throw new HttpError(400, "Empty file");
      } catch (err) {
        rmSync(path, { force: true });
        throw err;
      }
      const type = c.req.header("content-type") ?? "";
      const attachment: Attachment = {
        id,
        name: (c.req.query("name") ?? "").replace(/[\p{Cc}/\\]/gu, "").slice(0, 200) || "file",
        type: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream",
        size,
      };
      db.prepare("INSERT INTO files (id, name, type, size, uploader_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        id,
        attachment.name,
        attachment.type,
        size,
        c.get("user").id,
        Date.now(),
      );
      return c.json<z.infer<typeof AttachmentResponse>>({ attachment }, 201);
    })

    .get("/:id", (c) => {
      const file = db.prepare("SELECT * FROM files WHERE id = ?").get(c.req.param("id")) as FileRow | undefined;
      const userId = c.get("user").id;
      const message = file?.message_id ? getMessage(db, file.message_id) : null;
      const visible = message ? channelFor(db, message.channelId, userId) !== null : file?.uploader_id === userId;
      if (!file || !visible) throw new HttpError(404, "File not found");

      const inline = INLINE_TYPES.has(file.type);
      c.header("content-type", inline ? file.type : "application/octet-stream");
      c.header("content-length", String(file.size));
      c.header(
        "content-disposition",
        `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      );
      c.header("x-content-type-options", "nosniff");
      c.header("content-security-policy", "default-src 'none'; sandbox");
      c.header("cache-control", "private, max-age=31536000, immutable");
      return c.body(Readable.toWeb(createReadStream(pathOf(filesDir, file.id))) as ReadableStream);
    });
}
