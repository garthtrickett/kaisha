/** Where the user is, as kept in the URL hash. */
export type Route =
  | { page: "home" }
  | { page: "channel"; channelId: string; messageId: string | null }
  | { page: "inbox" }
  | { page: "issues" }
  | { page: "issue"; number: number; messageId: string | null }
  | { page: "signin"; token: string };

export function parseRoute(hash: string): Route {
  const [, page, a, b] = hash.split("/");
  if (page === "signin" && a) return { page: "signin", token: a };
  if (page === "c" && a) return { page: "channel", channelId: a, messageId: b || null };
  if (page === "i" && /^\d+$/.test(a ?? "")) return { page: "issue", number: Number(a), messageId: b || null };
  if (page === "inbox") return { page: "inbox" };
  if (page === "issues") return { page: "issues" };
  return { page: "home" };
}

export const channelUrl = (channelId: string, messageId?: string): string =>
  `#/c/${channelId}${messageId ? `/${messageId}` : ""}`;
export const issueUrl = (number: number, messageId?: string): string =>
  `#/i/${number}${messageId ? `/${messageId}` : ""}`;
export const INBOX_URL = "#/inbox";
export const ISSUES_URL = "#/issues";
