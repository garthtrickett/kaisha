// Usage: node backup.mjs <data dir> <backup dir>
// Keeps 14 daily database copies and a mirror of the uploads. Safe while Kaisha is running.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [data, backups] = process.argv.slice(2);
if (!data || !backups) throw new Error("Usage: node backup.mjs <data dir> <backup dir>");
mkdirSync(backups, { recursive: true, mode: 0o700 });

const target = join(backups, `kaisha-${new Date().toISOString().slice(0, 10)}.db`);
rmSync(target, { force: true });
const live = new DatabaseSync(join(data, "kaisha.db"), { readOnly: true });
live.prepare("VACUUM INTO ?").run(target);
live.close();

const copy = new DatabaseSync(target, { readOnly: true });
const { integrity_check: result } = copy.prepare("PRAGMA integrity_check").get();
copy.close();
if (result !== "ok") throw new Error(`Backup is damaged: ${result}`);

const old = readdirSync(backups).filter((f) => /^kaisha-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -14);
for (const f of old) rmSync(join(backups, f));

const files = join(data, "files");
const mirror = join(backups, "files");
if (existsSync(files)) {
  const current = new Set(readdirSync(files));
  cpSync(files, mirror, { recursive: true, force: false }); // uploads never change
  for (const f of readdirSync(mirror)) if (!current.has(f)) rmSync(join(mirror, f));
}
console.log(`Backed up to ${target}`);
