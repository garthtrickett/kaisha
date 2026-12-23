/** Gets video and audio ready to play, in the background and one at a time. They can be sent meanwhile. */
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db";
import { conversionFor, renamed } from "./rules";
import { getFile, pathOf, type StoredFile } from "./store";
import type { MediaTools } from "./tools";

export interface MediaDeps {
  db: Db;
  filesDir: string;
  /** Without these, files stay as they were uploaded. */
  media: MediaTools | null;
  /** Runs `write`, and tells whoever can see the file. */
  announce: (file: StoredFile, write: () => void) => void;
}

export type MediaWork = Readonly<{ needed: (type: string) => boolean; add: (id: string) => void }>;

/** Offers it as it is, instead of a player that would do nothing. */
const DOWNLOAD = "application/octet-stream";

export function mediaWork({ db, filesDir, media, announce }: MediaDeps): MediaWork {
  const workDir = `${filesDir}-work`;
  rmSync(workDir, { recursive: true, force: true }); // whatever a crash left behind

  const finish = (id: string, change: Pick<StoredFile, "name" | "type" | "size">): void => {
    const file = getFile(db, id);
    if (!file) return; // deleted meanwhile
    announce(file, () =>
      db.prepare("UPDATE files SET state = 'ready', name = ?, type = ?, size = ? WHERE id = ?").run(change.name, change.type, change.size, id),
    );
  };

  async function prepare(id: string): Promise<void> {
    const file = getFile(db, id);
    if (!file) return;
    const path = pathOf(filesDir, id);
    const conversion = media ? conversionFor(await media.probe(path)) : "plays as is";
    if (conversion === "unplayable") return finish(id, { ...file, type: DOWNLOAD });
    if (!media || conversion === "plays as is") return finish(id, file);
    mkdirSync(workDir, { recursive: true });
    const made = join(workDir, id);
    await media.convert(path, made, conversion.args);
    const { size } = statSync(made);
    if (!getFile(db, id)) return rmSync(made);
    // The file first: if we stop in between, the next start does it again and gets the same.
    renameSync(made, path);
    finish(id, { name: renamed(file.name, conversion.extension), type: conversion.type, size });
  }

  let last: Promise<void> = Promise.resolve();
  const add = (id: string): void => {
    last = last
      .then(() => prepare(id))
      .catch((err: unknown) => {
        console.error(`Could not prepare file ${id}:`, err);
        const file = getFile(db, id);
        if (file) finish(id, { ...file, type: DOWNLOAD });
      });
  };

  const unfinished = db.prepare("SELECT id FROM files WHERE state = 'processing' ORDER BY id").all() as { id: string }[];
  unfinished.forEach((f) => add(f.id));

  return { needed: (type) => media !== null && /^(video|audio)\//.test(type), add };
}
