/** Pure text helpers: message markup, @mention completion and issue drafts. */
import { ISSUE_PREFIX, MENTION, type MailAddress, type MailMessage, type Message, type NewIssue, type User } from "@kaisha/protocol";

export type Token =
  | { kind: "text" | "code" | "block" | "link"; text: string }
  | { kind: "mention"; text: string; name: string }
  | { kind: "issue"; text: string; number: number };

const TOKENS = new RegExp(
  [
    "```\\n?(?<block>[\\s\\S]+?)\\n?```",
    "`(?<code>[^`\\n]+)`",
    "(?<link>https?://[^\\s<>\"]*[^\\s<>\".,;:!?)\\]'])",
    `\\b${ISSUE_PREFIX}-(?<issue>\\d+)\\b`,
    MENTION.source.replace("@(", "@(?<mention>"),
  ].join("|"),
  "gu",
);

export function tokenize(body: string): Token[] {
  const tokens: Token[] = [];
  let end = 0;
  for (const m of body.matchAll(TOKENS)) {
    if (m.index > end) tokens.push({ kind: "text", text: body.slice(end, m.index) });
    end = m.index + m[0].length;
    const g = m.groups!;
    if (g.block !== undefined) tokens.push({ kind: "block", text: g.block });
    else if (g.code !== undefined) tokens.push({ kind: "code", text: g.code });
    else if (g.link !== undefined) tokens.push({ kind: "link", text: g.link });
    else if (g.issue !== undefined) tokens.push({ kind: "issue", text: m[0], number: Number(g.issue) });
    else tokens.push({ kind: "mention", text: m[0], name: g.mention! });
  }
  if (end < body.length) tokens.push({ kind: "text", text: body.slice(end) });
  return tokens;
}

/** The @name being typed just before the cursor, if any. */
export function mentionBeingTyped(text: string, cursor: number): string | null {
  return /(?:^|[\s(])@([\p{L}\p{N}._-]*)$/u.exec(text.slice(0, cursor))?.[1] ?? null;
}

export const matchUsers = (users: readonly User[], typed: string): readonly User[] =>
  users
    .filter((u) => u.name.toLowerCase().startsWith(typed.toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 6);

export function completeMention(text: string, cursor: number, name: string): { text: string; cursor: number } {
  const start = text.slice(0, cursor).lastIndexOf("@");
  const before = `${text.slice(0, start)}@${name} `;
  return { text: before + text.slice(cursor), cursor: before.length };
}

/** A new issue prefilled from a message, linking back to it. */
export function issueFromMessage(message: Message): NewIssue {
  const firstLine = message.body.split("\n")[0]!.trim();
  const title = firstLine.length > 100 ? `${firstLine.slice(0, 99)}…` : firstLine;
  return {
    title,
    description: message.body === title ? "" : message.body,
    source: { channelId: message.channelId, messageId: message.id },
  };
}

export const fileSize = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** The time if it was today, otherwise the date. */
export const when = (at: number): string =>
  (new Date(at).toDateString() === new Date().toDateString() ? timeFmt : dateFmt).format(at);

/** The date too, unless it was today. */
export const dayAndTime = (at: number): string =>
  new Date(at).toDateString() === new Date().toDateString() ? timeFmt.format(at) : `${dateFmt.format(at)}, ${timeFmt.format(at)}`;

export const splitAddresses = (typed: string): string[] => typed.split(/[,;\s]+/).filter(Boolean);

/** Who an answer goes to. Answering your own message continues with the same people. */
export function replyRecipients(m: MailMessage, mine: string, all: boolean): { to: string[]; cc: string[] } {
  const others = (list: readonly MailAddress[]) => list.map((a) => a.address).filter((a) => a.toLowerCase() !== mine.toLowerCase());
  const to = m.outgoing ? others(m.to) : (m.replyTo.length ? m.replyTo : [m.from]).map((a) => a.address);
  const rest = all ? [...(m.outgoing ? [] : others(m.to)), ...others(m.cc)] : [];
  return { to, cc: [...new Set(rest)].filter((a) => !to.includes(a)) };
}

export const replySubject = (subject: string): string => (/^re:/i.test(subject) ? subject : `Re: ${subject}`);

/**
 * A page for an email's HTML, shown in a frame that can't run scripts. The policy
 * comes first so nothing loads from outside; images do only once asked for,
 * because they tell the sender when and where it was opened.
 */
export function emailPage(html: string, images: boolean): string {
  const policy = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${images ? " https:" : ""}`;
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><meta charset="utf-8"><base target="_blank"><style>:root{color-scheme:light}body{margin:0;padding:12px;font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>${html}`;
}

/** Whether an email would show more with images on. */
export const hasRemoteImages = (html: string): boolean => /(?:src|background)\s*=\s*["']?https?:|url\(\s*["']?https?:/i.test(html);
