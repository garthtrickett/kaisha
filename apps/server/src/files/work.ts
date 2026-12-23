/** Gets video and audio ready to play, then writes out what is said, in the background. They can be sent meanwhile. */
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db";
import { cleanTranscript, conversionFor, isWorthTranscribing, renamed } from "./rules";
import { getFile, pathOf, type SentIn, type StoredFile } from "./store";
import type { MediaTools } from "./tools";

export interface MediaDeps {
  db: Db;
  filesDir: string;
  /** Without these, files stay as they were uploaded. */
  media: MediaTools | null;
  /** Runs `write`, which changes a file, and tells whoever can see what it was sent in. */
  announce: (sentIn: SentIn, write: () => void) => void;
}

export type MediaWork = Readonly<{ needed: (type: string) => boolean; add: (id: string, type: string) => void }>;

/** Offers it as it is, instead of a player that would do nothing. */
const DOWNLOAD = "application/octet-stream";

export function mediaWork({ db, filesDir, media, announce }: MediaDeps): MediaWork {
  const workDir = `${filesDir}-work`;
  rmSync(workDir, { recursive: true, force: true }); // whatever a crash left behind

  /** Null when the file was deleted meanwhile. */
  const change = (id: string, to: Partial<Pick<StoredFile, "name" | "type" | "size" | "state" | "transcript">>): StoredFile | null => {
    const file = getFile(db, id);
    if (!file) return null;
    const { name, type, size, state, transcript } = { ...file, ...to };
    const write = () =>
      void db.prepare("UPDATE files SET name = ?, type = ?, size = ?, state = ?, transcript = ? WHERE id = ?").run(name, type, size, state, transcript, id);
    if (file.sentIn) announce(file.sentIn, write);
    else write();
    return getFile(db, id);
  };

  /** Makes it playable, and says whether there's something to write out. */
  async function prepare(tools: MediaTools, file: StoredFile): Promise<StoredFile | null> {
    const { id } = file;
    const path = pathOf(filesDir, id);
    const probe = await tools.probe(path);
    const conversion = conversionFor(probe);
    if (conversion === "unplayable") return change(id, { type: DOWNLOAD, state: "ready" });
    const state = isWorthTranscribing(probe) ? "transcribing" : "ready";
    if (conversion === "plays as is") return change(id, { state });

    mkdirSync(workDir, { recursive: true });
    const made = join(workDir, id);
    await tools.convert(path, made, conversion.args);
    const { size } = statSync(made);
    if (!getFile(db, id)) return (rmSync(made), null);
    // The file first: if we stop in between, the next start does it again and gets the same.
    renameSync(made, path);
    return change(id, { name: renamed(file.name, conversion.extension), type: conversion.type, size, state });
  }

  async function work(id: string): Promise<void> {
    const found = getFile(db, id);
    if (!found || found.state === "ready") return;
    if (!media) return void change(id, { state: "ready" });
    const file = found.state === "processing" ? await prepare(media, found) : found;
    if (file?.state !== "transcribing") return;
    change(id, { transcript: cleanTranscript(await media.transcribe(pathOf(filesDir, id))), state: "ready" });
  }

  // Voice notes don't wait for someone's long video.
  const queues = { audio: Promise.resolve(), video: Promise.resolve() };
  const add = (id: string, type: string): void => {
    const queue = type.startsWith("audio/") ? "audio" : "video";
    queues[queue] = queues[queue]
      .then(() => work(id))
      .catch((err: unknown) => {
        console.error(`Could not prepare file ${id}:`, err);
        // Without a transcript if that's what failed, otherwise as it is.
        const isPlayable = getFile(db, id)?.state === "transcribing";
        change(id, { state: "ready", ...(!isPlayable && { type: DOWNLOAD }) });
      });
  };

  const unfinished = db.prepare("SELECT id, type FROM files WHERE state != 'ready' ORDER BY id").all() as { id: string; type: string }[];
  unfinished.forEach((f) => add(f.id, f.type));

  return { needed: (type) => media !== null && /^(video|audio)\//.test(type), add };
}
