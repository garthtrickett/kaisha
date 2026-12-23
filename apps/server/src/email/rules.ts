/** Pure email decisions. */
import type { InboxItem, MailAddress } from "@kaisha/protocol";

/** What Gmail says about a message, and can change its mind about. */
export type MailFlags = Readonly<{ uid: number; seen: boolean; inInbox: boolean }>;

/** A message as it arrives from Gmail. */
export type IncomingMail = MailFlags &
  Readonly<{
    threadId: string;
    messageId: string | null;
    references: string;
    from: MailAddress;
    to: readonly MailAddress[];
    cc: readonly MailAddress[];
    replyTo: readonly MailAddress[];
    subject: string;
    text: string;
    html: string | null;
    attachments: readonly { name: string; type: string; size: number }[];
    at: number;
    outgoing: boolean;
    /** In Gmail's Primary tab, rather than promotions, social and so on. */
    primary: boolean;
  }>;

const RECENT = 14 * 24 * 60 * 60_000;

/** Unread mail from people belongs in the inbox. Older mail was there before Kaisha and stays out of the way. */
export const needsAttention = (m: IncomingMail, now: number): boolean =>
  !m.outgoing && !m.seen && m.inInbox && m.primary && m.at > now - RECENT;

/**
 * Follows what the user did in Gmail: archiving a conversation finishes it here,
 * reading it reads it here. Only changes count, so what they did in Kaisha stands.
 */
export function stateAfterGmail(
  state: InboxItem["state"],
  before: readonly MailFlags[],
  after: readonly MailFlags[],
): InboxItem["state"] {
  const inInbox = (flags: readonly MailFlags[]) => flags.some((f) => f.inInbox);
  const unread = (flags: readonly MailFlags[]) => flags.some((f) => !f.seen);
  if (inInbox(before) && !inInbox(after)) return "done";
  if (state === "unread" && unread(before) && !unread(after)) return "read";
  return state;
}

/** The other direction: what a change in the Kaisha inbox means for the conversation in Gmail. */
export function gmailAfterState(
  before: InboxItem["state"],
  after: InboxItem["state"],
): Readonly<{ seen: boolean; inInbox?: boolean }> {
  if (after === "done") return { seen: true, inInbox: false };
  return { seen: after === "read", ...(before === "done" && { inInbox: true }) };
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const HIDDEN = new Set(["style", "script", "head", "title"]);
const BREAKS = new Set(["br", "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6"]);

/** Text between tags. One pass, so a hostile email can't make it slow. */
function withoutTags(html: string): string {
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase()); // keeps every position the same
  const out: string[] = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    out.push(html.slice(at, open));
    const comment = html.startsWith("<!--", open);
    const name = comment ? "" : /^<[/!?]?([a-z][a-z0-9]*)/.exec(lower.slice(open, open + 20))?.[1];
    if (name === undefined) {
      out.push("<");
      at = open + 1;
      continue;
    }
    let close = comment ? html.indexOf("-->", open) + 2 : html.indexOf(">", open);
    if (close > 1 && HIDDEN.has(name) && lower[open + 1] !== "/") {
      const end = lower.indexOf(`</${name}`, close);
      close = end < 0 ? -1 : html.indexOf(">", end);
    }
    if (close <= 1) return out.join(""); // never closed, so the rest isn't text
    out.push(BREAKS.has(name) ? "\n" : " ");
    at = close + 1;
  }
  out.push(html.slice(at));
  return out.join("");
}

/** Readable text for search and previews. Never shown as HTML. */
export function textFromHtml(html: string): string {
  return withoutTags(html)
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,8}));/gi, (all, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? all;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n\s*/g, "\n")
    .trim();
}

/** The first words of what someone wrote, without the message they're quoting. */
export function previewOf(text: string): string {
  const own = text.split(/^(?:>|On .{5,200} wrote:|-{2,} ?Original Message)/m)[0]!.trim() || text;
  // Newsletters pad their preview with invisible characters.
  return own.replace(/[\u00ad\u034f\u200b-\u200f\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
}

export const nameOf = (a: MailAddress): string => a.name || a.address;

/** Threading headers for an answer to a message. */
export function replyHeaders(original: { messageId: string | null; references: string }) {
  if (!original.messageId) return {};
  return { inReplyTo: original.messageId, references: `${original.references} ${original.messageId}`.trim() };
}
