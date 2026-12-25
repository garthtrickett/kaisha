import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { alarmProgram, type Alarm } from "./alerts";
import { parseAllowed } from "./auth";
import { openDb } from "./db";
import { parseMailboxes } from "./email";
import { dockerMedia } from "./files";
import { createMailer } from "./mail";
import { startServer } from "./server";
import { liveKit } from "./voice";

const here = dirname(fileURLToPath(import.meta.url));
const dbPath = resolve(process.env.KAISHA_DB ?? resolve(here, "../../../data/kaisha.db"));
mkdirSync(dirname(dbPath), { recursive: true });

const host = process.env.HOST ?? "127.0.0.1";
const devLogin = process.env.KAISHA_DEV_LOGIN === "1";
const allowedEmails = parseAllowed(process.env.KAISHA_ALLOWED_EMAILS);
const appUrl = (process.env.KAISHA_URL ?? "http://localhost:5173").replace(/\/+$/, "");

if (!allowedEmails.length && !devLogin) {
  console.warn("Nobody can sign in: set KAISHA_ALLOWED_EMAILS, e.g. jo@example.com,@example.org");
}

const { KAISHA_ALARM_COMMAND: alarmCommand, KAISHA_ALARM_EMAIL: alarmEmail } = process.env;
const alarm: Alarm | null = alarmCommand && alarmEmail ? { email: alarmEmail, ring: alarmProgram(alarmCommand), waitMs: 10_000 } : null;

// Kaisha asks LiveKit at one address, and browsers reach it through another.
const { KAISHA_LIVEKIT_KEY: livekitKey, KAISHA_LIVEKIT_SECRET: livekitSecret, KAISHA_LIVEKIT_URL: livekitUrl } = process.env;
const voice =
  livekitKey && livekitSecret && livekitUrl
    ? liveKit({ url: livekitUrl, api: process.env.KAISHA_LIVEKIT_API ?? "http://127.0.0.1:7880", key: livekitKey, secret: livekitSecret })
    : null;

const { port } = await startServer({
  db: openDb(dbPath),
  port: Number(process.env.PORT ?? 8787),
  host,
  appUrl,
  allowedEmails,
  devLogin,
  filesDir: resolve(process.env.KAISHA_FILES ?? resolve(dirname(dbPath), "files")),
  media: process.env.KAISHA_MEDIA_IMAGE ? dockerMedia(process.env.KAISHA_MEDIA_IMAGE) : null,
  sendMail: createMailer(process.env.KAISHA_SMTP_URL, process.env.KAISHA_MAIL_FROM ?? "Kaisha <kaisha@localhost>"),
  support: {
    name: process.env.KAISHA_SUPPORT_NAME ?? "Support",
    hint: process.env.KAISHA_SUPPORT_HINT ?? "",
  },
  alarm,
  voice,
  mailboxes: parseMailboxes(process.env.KAISHA_MAILBOXES),
  webDist: resolve(here, "../../web/dist"),
});
console.log(`kaisha server on http://${host}:${port} (db: ${dbPath})`);
