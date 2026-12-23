/** Attachments: uploaded first, then attached to a message when it's sent. */
import { createReadStream, createWriteStream, mkdirSync, rmSync, statfsSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { MAX_FILE_BYTES, MAX_FILE_LABEL, showAs, type AttachmentResponse } from "@kaisha/protocol";
import { Hono, type Context } from "hono";
import type { z } from "zod";
import type { AuthedEnv, Viewer } from "../auth";
import type { Db } from "../db";
import { HttpError } from "../http";
import { newId } from "../id";
import { rangeOf } from "./rules";
import { getFile, pathOf, toAttachment, type SentIn, type StoredFile } from "./store";
import type { MediaTools } from "./tools";
import type { MediaWork } from "./work";

/** Kept free for the database and everything else on this machine. */
const MIN_FREE_BYTES = 3 * 1024 ** 3;

export interface FileDeps {
  db: Db;
  filesDir: string;
  work: MediaWork;
}

/** `canSee`: whether they may see something that was sent. Their own unsent files they always may. */
export function fileRoutes({ canSee, media, ...deps }: FileDeps & { media: MediaTools | null; canSee: (sentIn: SentIn, viewer: Viewer) => boolean }) {
  const { db, filesDir } = deps;
  mkdirSync(filesDir, { recursive: true });

  const visibleFile = (id: string, viewer: Viewer): StoredFile => {
    const file = getFile(db, id);
    if (!file || !(file.sentIn ? canSee(file.sentIn, viewer) : file.uploaderId === viewer.user.id)) throw new HttpError(404, "File not found");
    return file;
  };

  // One at a time: a picture can be small to send and huge to open.
  let lastShrunk: Promise<unknown> = Promise.resolve();
  const shrink = (tools: MediaTools, path: string): Promise<Buffer> => {
    const shrunk = lastShrunk.then(() => tools.shrink(path));
    lastShrunk = shrunk.catch(() => {});
    return shrunk;
  };

  return new Hono<AuthedEnv>()
    .post("/", async (c) => {
      const file = await receiveFile(c, deps, c.get("user").id);
      return c.json<z.infer<typeof AttachmentResponse>>({ attachment: toAttachment(file) }, 201);
    })
    .get("/:id", (c) => serveFile(c, visibleFile(c.req.param("id"), c.var), filesDir))
    .get("/:id/picture", async (c) => {
      const file = visibleFile(c.req.param("id"), c.var);
      if (showAs(file) !== "image") throw new HttpError(400, `${file.name} isn't a picture. GET /api/files/${file.id} downloads it.`);
      if (!media) throw new HttpError(501, `This Kaisha can't shrink pictures. GET /api/files/${file.id} downloads the original.`);
      const jpeg = await shrink(media, pathOf(filesDir, file.id)).catch((err: unknown) => {
        console.error(`Could not shrink file ${file.id}:`, err);
        throw new HttpError(422, `${file.name} can't be opened. It may be damaged.`);
      });
      return c.body(new Uint8Array(jpeg), 200, { "content-type": "image/jpeg", "x-content-type-options": "nosniff", "cache-control": "private, no-store" });
    });
}

export async function receiveFile(c: Context, { db, filesDir, work }: FileDeps, uploaderId: string): Promise<StoredFile> {
  const body = c.req.raw.body;
  if (!body) throw new HttpError(400, "Empty file");
  const { bavail, bsize } = statfsSync(filesDir);
  if (bavail * bsize < MIN_FREE_BYTES) throw new HttpError(507, "Kaisha is almost out of disk space, so it can't take files right now");
  const id = newId();
  const path = pathOf(filesDir, id);
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length;
      done(size > MAX_FILE_BYTES ? new HttpError(413, `Files can be up to ${MAX_FILE_LABEL}`) : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(body as NodeWebStream), limit, createWriteStream(path));
    if (size === 0) throw new HttpError(400, "Empty file");
  } catch (err) {
    rmSync(path, { force: true });
    throw err;
  }
  const given = (c.req.header("content-type") ?? "").split(";")[0]!.trim(); // recorders add their codecs
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(given) ? given : "application/octet-stream";
  const name = (c.req.query("name") ?? "").replace(/[\p{Cc}/\\]/gu, "").slice(0, 200) || "file";
  const state = work.needed(type) ? "processing" : "ready";
  db.prepare("INSERT INTO files (id, name, type, size, state, uploader_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    ...[id, name, type, size, state, uploaderId, Date.now()],
  );
  if (state === "processing") work.add(id, type);
  return getFile(db, id)!;
}

export function serveFile(c: Context, file: StoredFile, filesDir: string): Response {
  // Only these are shown inside the app; anything else (SVG, HTML) could run scripts, so it downloads.
  const inline = showAs(file) !== "download";
  c.header("content-type", inline ? file.type : "application/octet-stream");
  c.header("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  c.header("x-content-type-options", "nosniff");
  c.header("content-security-policy", "default-src 'none'; sandbox");
  c.header("cache-control", file.state !== "processing" ? "private, max-age=31536000, immutable" : "private, no-store");
  c.header("accept-ranges", "bytes");

  const range = rangeOf(c.req.header("range"), file.size);
  if (range === "impossible") {
    c.header("content-range", `bytes */${file.size}`);
    return c.body(null, 416);
  }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  if (range) c.header("content-range", `bytes ${start}-${end}/${file.size}`);
  c.header("content-length", String(end - start + 1));
  const stream = createReadStream(pathOf(filesDir, file.id), { start, end });
  return c.body(Readable.toWeb(stream) as ReadableStream, range ? 206 : 200);
}
