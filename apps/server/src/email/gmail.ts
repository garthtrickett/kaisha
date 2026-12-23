/**
 * The impure edge of email: Gmail over IMAP and SMTP, using app passwords.
 *
 * New mail is noticed at once. Reading and archiving go both ways: from here
 * right away, and from Gmail within a minute for what's open in the inbox.
 * Those are the only changes ever made in Gmail; nothing here deletes mail.
 */
import type { MailAddress } from "@kaisha/protocol";
import { ImapFlow, type FetchMessageObject } from "imapflow";
import nodemailer from "nodemailer";
import PostalMime, { type Address } from "postal-mime";
import { emailOf, userByEmail } from "../auth";
import type { Db } from "../db";
import type { Broadcaster } from "../sync";
import { textFromHtml, type IncomingMail, type MailFlags } from "./rules";
import { addMail, allMailUids, applyFlags, cursorOf, markSaved, openMailUids, startCopy, unsavedMail } from "./store";

export type Mailbox = Readonly<{ address: string; password: string }>;

export type OutgoingEmail = Readonly<{
  from: MailAddress;
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
}>;

/** `unknown`: the connection broke at a point where Gmail may already have accepted it. */
export type SendResult = Readonly<{ status: "sent" | "unknown" } | { status: "refused"; reason: string }>;

export interface MailGateway {
  /** The user's connected address, if they have one. */
  addressOf(userId: string): string | null;
  /** There are changes to pass on to Gmail. */
  changed(userId: string): void;
  send(userId: string, email: OutgoingEmail): Promise<SendResult>;
  /** Null when Gmail can't be reached or no longer has it. */
  attachment(userId: string, uid: number, index: number): Promise<{ name: string; type: string; content: Uint8Array } | null>;
}

/** `address:password` pairs separated by commas. */
export function parseMailboxes(raw: string | undefined): Mailbox[] {
  return (raw ?? "")
    .split(",")
    .filter((pair) => pair.trim())
    .map((pair) => {
      const [address, password] = pair.split(":").map((s) => s.trim());
      if (!address?.includes("@") || !password) throw new Error("KAISHA_MAILBOXES must look like jo@example.com:app-password");
      return { address: address.toLowerCase(), password: password.replace(/ /g, "") };
    });
}

/** What to start with. After that, everything new is copied. */
const FIRST_COPY = "in:inbox category:primary newer_than:90d";
const BATCH = 50;
const MINUTE = 60_000;
const MAX_TEXT = 100_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function connectGmail(db: Db, live: Broadcaster, mailboxes: readonly Mailbox[]): MailGateway {
  const sessions = new Map<string, Session>();

  async function keepConnected(box: Mailbox): Promise<never> {
    for (let failures = 0; ; ) {
      const userId = userByEmail(db, box.address)?.id;
      if (userId) {
        const session = new Session(db, live, userId, box);
        sessions.set(userId, session);
        await session.run(() => (failures = 0)).catch((err: Error) => console.error("Email connection:", err.message));
        sessions.delete(userId);
      }
      await sleep(userId ? Math.min(5 * MINUTE, 5000 * 2 ** failures++) : MINUTE / 2);
    }
  }
  for (const box of mailboxes) void keepConnected(box);

  const boxOf = (userId: string): Mailbox | undefined => {
    const email = emailOf(db, userId)?.toLowerCase();
    return mailboxes.find((b) => b.address === email);
  };

  return {
    addressOf: (userId) => boxOf(userId)?.address ?? null,

    changed: (userId) => sessions.get(userId)?.wake(),

    async send(userId, email) {
      const box = boxOf(userId);
      if (!box) return { status: "refused", reason: "No email account is connected" };
      const transport = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        auth: { user: box.address, pass: box.password },
        connectionTimeout: 15_000,
        socketTimeout: MINUTE,
      });
      try {
        await transport.sendMail({ ...email, to: [...email.to], cc: [...email.cc] });
        sessions.get(userId)?.wake(); // Gmail files the sent copy; go and get it
        return { status: "sent" };
      } catch (err) {
        const { responseCode, command, message } = err as { responseCode?: number; command?: string; message: string };
        const beforeContent = command !== undefined && command !== "DATA";
        return responseCode || beforeContent ? { status: "refused", reason: message } : { status: "unknown" };
      }
    },

    attachment: async (userId, uid, index) => (await sessions.get(userId)?.attachment(uid, index)) ?? null,
  };
}

/** One connection to one mailbox, from sign-in until it drops. */
class Session {
  private readonly client: ImapFlow;
  /** Something may have changed since the last look. */
  private stale = false;
  private wakeUp: (() => void) | null = null;

  constructor(
    private readonly db: Db,
    private readonly live: Broadcaster,
    private readonly userId: string,
    box: Mailbox,
  ) {
    this.client = new ImapFlow({
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      auth: { user: box.address, pass: box.password },
      logger: false,
    });
    this.client.on("error", (err: Error) => console.error("Email connection:", err.message));
    this.client.on("exists", () => this.wake());
    this.client.on("close", () => this.wake());
  }

  wake(): void {
    this.stale = true;
    this.wakeUp?.();
  }

  async run(onHealthy: () => void): Promise<void> {
    await this.client.connect();
    try {
      const all = (await this.client.list()).find((f) => f.specialUse === "\\All");
      if (!all) throw new Error("Turn on 'Show in IMAP' for All Mail in Gmail's label settings");
      const { uidValidity } = await this.client.mailboxOpen(all.path);
      if (cursorOf(this.db, this.userId)?.uidValidity !== String(uidValidity)) {
        startCopy(this.db, this.userId, String(uidValidity));
      }
      for (let nextFull = 0; this.client.usable; ) {
        this.stale = false;
        const full = Date.now() >= nextFull;
        if (full) nextFull = Date.now() + 15 * MINUTE;
        await this.saveChanges(); // first, so what Gmail says next already includes them
        await this.refreshFlags(full ? allMailUids(this.db, this.userId) : openMailUids(this.db, this.userId));
        await this.fetchNew();
        onHealthy();
        await this.pause(MINUTE);
      }
    } finally {
      this.client.close();
    }
  }

  private async pause(ms: number): Promise<void> {
    if (this.stale) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wakeUp = null;
  }

  private async search(query: { gmraw: string } | { uid: string }): Promise<number[]> {
    const found = await this.client.search(query, { uid: true });
    if (!found) throw new Error("Search failed");
    return found;
  }

  private async fetchNew(): Promise<void> {
    const lastUid = cursorOf(this.db, this.userId)?.lastUid ?? 0;
    const newest = (await this.search({ uid: "*" }))[0] ?? 0;
    const found = await this.search(lastUid ? { uid: `${lastUid + 1}:*` } : { gmraw: FIRST_COPY });
    // "n:*" always matches the newest message, even when it's older than n.
    const uids = found.filter((uid) => uid > lastUid).sort((a, b) => a - b);
    if (!uids.length) return;
    const primary = new Set(await this.search({ gmraw: "in:inbox category:primary newer_than:14d" }));
    for (let i = 0; i < uids.length; i += BATCH) {
      const chunk = uids.slice(i, i + BATCH);
      const batch: IncomingMail[] = [];
      const query = { uid: true, source: true, flags: true, labels: true, threadId: true, internalDate: true };
      for await (const m of this.client.fetch(chunk.join(","), query, { uid: true })) {
        if (!m.labels?.has("\\Draft")) batch.push(await toIncoming(m, primary.has(m.uid)));
      }
      if (!this.client.usable) throw new Error("Disconnected");
      const last = i + BATCH >= uids.length;
      // The first copy leaves gaps, so it only counts once it's complete, and then up to the newest message.
      const copiedTo = lastUid ? chunk[chunk.length - 1]! : last ? Math.max(newest, chunk[chunk.length - 1]!) : 0;
      addMail(this.db, this.live, this.userId, batch, copiedTo);
    }
  }

  private async saveChanges(): Promise<void> {
    for (const unsaved of unsavedMail(this.db, this.userId)) {
      const { change, on, uids } = unsaved;
      const flags = [change === "seen" ? "\\Seen" : "\\Inbox"];
      const options = { uid: true, useLabels: change === "inbox" };
      const range = uids.join(",");
      const saved = on
        ? await this.client.messageFlagsAdd(range, flags, options)
        : await this.client.messageFlagsRemove(range, flags, options);
      if (!saved) throw new Error("Gmail didn't take a change; it will be tried again");
      markSaved(this.db, this.userId, unsaved);
    }
  }

  private async refreshFlags(uids: readonly number[]): Promise<void> {
    if (!uids.length) return;
    const latest: MailFlags[] = [];
    const wanted = new Set(uids);
    // Naming thousands of messages one by one makes too long a command.
    const range = uids.length > 500 ? `${Math.min(...uids)}:*` : uids.join(",");
    for await (const m of this.client.fetch(range, { uid: true, flags: true, labels: true }, { uid: true })) {
      if (wanted.has(m.uid)) latest.push(flagsOf(m));
    }
    // A cut-off answer would look like deleted mail.
    if (!this.client.usable) throw new Error("Disconnected");
    applyFlags(this.db, this.live, this.userId, uids, latest);
  }

  async attachment(uid: number, index: number) {
    const m = await this.client.fetchOne(String(uid), { source: true }, { uid: true }).catch(() => false as const);
    if (!m || !m.source) return null;
    const found = (await PostalMime.parse(m.source)).attachments[index];
    if (!found) return null;
    const content = typeof found.content === "string" ? Buffer.from(found.content) : new Uint8Array(found.content);
    return { name: found.filename ?? "attachment", type: found.mimeType, content };
  }
}

const flagsOf = (m: FetchMessageObject): MailFlags => ({
  uid: m.uid,
  seen: m.flags?.has("\\Seen") ?? false,
  inInbox: m.labels?.has("\\Inbox") ?? false,
});

const flatten = (list: readonly Address[] | undefined): MailAddress[] =>
  (list ?? []).flatMap((a) => (a.group ? flatten(a.group) : a.address ? [{ name: a.name, address: a.address }] : []));

async function toIncoming(m: FetchMessageObject, primary: boolean): Promise<IncomingMail> {
  // One unreadable message must not stop the rest from arriving.
  const mail = await PostalMime.parse(m.source ?? "").catch(() => null);
  const html = mail?.html || null;
  const text = mail?.text || (html ? textFromHtml(html) : mail ? "" : "This email couldn't be read. Open it in Gmail.");
  return {
    ...flagsOf(m),
    threadId: m.threadId ?? `uid-${m.uid}`,
    messageId: mail?.messageId ?? null,
    references: mail?.references ?? "",
    from: flatten(mail?.from && [mail.from])[0] ?? { name: "", address: "unknown sender" },
    to: flatten(mail?.to),
    cc: flatten(mail?.cc),
    replyTo: flatten(mail?.replyTo),
    subject: mail?.subject ?? "",
    text: text.slice(0, MAX_TEXT),
    html,
    attachments: (mail?.attachments ?? []).map((a) => ({
      name: a.filename ?? "attachment",
      type: a.mimeType,
      size: typeof a.content === "string" ? a.content.length : a.content.byteLength,
    })),
    at: new Date(m.internalDate ?? Date.now()).getTime(),
    outgoing: m.labels?.has("\\Sent") ?? false,
    primary,
  };
}
