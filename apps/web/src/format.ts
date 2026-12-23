/** Pure text helpers: message markup, @mention completion and issue drafts. */
import { ISSUE_PREFIX, MENTION, type Message, type NewIssue, type User } from "@kaisha/protocol";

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
