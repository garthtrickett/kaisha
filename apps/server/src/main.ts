import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db";
import { startServer } from "./server";

const here = dirname(fileURLToPath(import.meta.url));
const dbPath = resolve(process.env.KAISHA_DB ?? resolve(here, "../../../data/kaisha.db"));
mkdirSync(dirname(dbPath), { recursive: true });

const host = process.env.HOST ?? "127.0.0.1";
const { port } = await startServer({
  db: openDb(dbPath),
  port: Number(process.env.PORT ?? 8787),
  host,
  devLogin: process.env.KAISHA_DEV_LOGIN === "1",
  secureCookies: process.env.KAISHA_SECURE_COOKIES === "1",
  webDist: resolve(here, "../../web/dist"),
});
console.log(`kaisha server on http://${host}:${port} (db: ${dbPath})`);
