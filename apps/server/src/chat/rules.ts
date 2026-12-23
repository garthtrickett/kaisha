/** Pure chat decisions. */
import { ISSUE_PREFIX, wordsOf, type Message, type MessagePage } from "@kaisha/protocol";
import type { InboxEntry } from "../inbox";

/** Why `parent` can't take a reply in `channelId`, or null if it can. */
export function replyProblem(parent: Message | null, channelId: string): string | null {
  if (!parent || parent.channelId !== channelId) return "Thread parent is not in this channel";
  if (parent.parentId) return "Replies cannot have replies";
  if (parent.deletedAt) return "That message was deleted";
  return null;
}

/** Why `userId` can't edit or delete `message`, or null if they can. */
export function changeProblem(message: Message, userId: string): string | null {
  if (message.authorId !== userId) return "Only the author can change a message";
  if (message.deletedAt) return "That message was deleted";
  return null;
}

/** Turns `limit + 1` newest-first rows into an oldest-first page. */
export function toPage(newestFirst: readonly Message[], limit: number): MessagePage {
  return {
    messages: newestFirst.slice(0, limit).reverse(),
    hasMore: newestFirst.length > limit,
  };
}

export const clampLimit = (raw: string | undefined): number => Math.min(Math.max(Number(raw) || 50, 1), 100);

/**
 * Full-text query matching every word, the last one as a prefix. Null when there is nothing to search.
 * `alsoFor` gives what else counts as a word: customers are in text by their id.
 */
export function ftsQuery(input: string, alsoFor: (word: string) => readonly string[] = () => []): string | null {
  const words = input.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!words.length) return null;
  return words
    .map((w, i) => [i === words.length - 1 ? `"${w}"*` : `"${w}"`, ...alsoFor(w).map((other) => `"${other}"`)])
    .map((either) => `(${either.join(" OR ")})`)
    .join(" AND ");
}

/** Who gets a notification and an inbox item: watchers, people mentioned, and people in the thread. Never the author. */
export function notifyTargets(input: {
  message: Message;
  members: readonly string[] | null;
  watchers: readonly string[];
  threadUserIds: readonly string[];
}): readonly string[] {
  const { message, members } = input;
  const ids = new Set([...input.watchers, ...message.mentions, ...input.threadUserIds]);
  return [...ids].filter((id) => id !== message.authorId && (!members || members.includes(id)));
}

export type Place = Readonly<{ id: string; kind: "channel" | "dm" | "issue"; name: string }>;

/** How a new message shows up in the inbox of `userId`, one of its `notifyTargets`. */
export function inboxEntry(message: Message, place: Place, userId: string): InboxEntry {
  const mentioned = message.mentions.includes(userId);
  // Conversations and issues are one item each. In channels, each thread or mention is its own.
  const whole = place.kind === "issue" || (place.kind === "dm" && !message.parentId);
  const reason = whole && place.kind === "dm" ? "dm" : mentioned ? "mention" : place.kind === "issue" ? "comment" : "reply";
  return {
    userId,
    subject: whole ? place.id : (message.parentId ?? message.id),
    about: {
      actorId: message.authorId,
      channelId: message.channelId,
      threadId: place.kind === "issue" ? null : message.parentId, // issue discussions have no threads
      cause: { kind: "message", reason, messageId: message.id },
    },
  };
}

export const issueNumberOf = (place: Place): string => place.name.replace("issue:", "");

export function notificationFor(message: Message, authorName: string, place: Place, readable: (text: string) => string = (text) => text) {
  const title =
    place.kind === "dm"
      ? authorName
      : place.kind === "issue"
        ? `${authorName} on ${ISSUE_PREFIX}-${issueNumberOf(place)}`
        : `${authorName} in #${place.name}`;
  const body = readable(wordsOf(message));
  return {
    title,
    body: body.length > 200 ? `${body.slice(0, 199)}…` : body,
    url: place.kind === "issue" ? `/#/i/${issueNumberOf(place)}` : `/#/c/${place.id}`,
    tag: place.id,
  };
}
