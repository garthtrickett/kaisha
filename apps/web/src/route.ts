/** Where the user is, as kept in the URL hash. */
export type Route =
  | { page: "home" }
  /** With `isAnswering` the user answered a call from its notification. */
  | { page: "channel"; channelId: string; messageId: string | null; isAnswering: boolean }
  | { page: "inbox" }
  | { page: "mail" }
  | { page: "mail-thread"; threadId: string }
  | { page: "support" }
  | { page: "conversation"; conversationId: string }
  | { page: "customers"; companyId: string | null }
  | { page: "issues" }
  | { page: "resources" }
  | { page: "resource"; resourceId: string }
  | { page: "code" }
  | { page: "issue"; number: number; messageId: string | null }
  | { page: "signin"; token: string };

export function parseRoute(hash: string): Route {
  const [, page, a, b] = hash.split("/");
  if (page === "signin" && a) return { page: "signin", token: a };
  if (page === "c" && a) return { page: "channel", channelId: a, messageId: b && b !== "answer" ? b : null, isAnswering: b === "answer" };
  if (page === "i" && /^\d+$/.test(a ?? "")) return { page: "issue", number: Number(a), messageId: b || null };
  if (page === "inbox") return { page: "inbox" };
  if (page === "mail") return a ? { page: "mail-thread", threadId: a } : { page: "mail" };
  if (page === "support") return a ? { page: "conversation", conversationId: a } : { page: "support" };
  if (page === "customers") return { page: "customers", companyId: a || null };
  if (page === "issues") return { page: "issues" };
  if (page === "resources") return a ? { page: "resource", resourceId: a } : { page: "resources" };
  if (page === "code") return { page: "code" };
  return { page: "home" };
}

export const channelUrl = (channelId: string, messageId?: string): string =>
  `#/c/${channelId}${messageId ? `/${messageId}` : ""}`;
export const issueUrl = (number: number, messageId?: string): string =>
  `#/i/${number}${messageId ? `/${messageId}` : ""}`;
export const INBOX_URL = "#/inbox";
export const MAIL_URL = "#/mail";
export const mailUrl = (threadId: string): string => `${MAIL_URL}/${threadId}`;
export const SUPPORT_URL = "#/support";
export const supportUrl = (conversationId: string): string => `${SUPPORT_URL}/${conversationId}`;
export const CUSTOMERS_URL = "#/customers";
export const companyUrl = (companyId: string): string => `${CUSTOMERS_URL}/${companyId}`;
export const ISSUES_URL = "#/issues";
export const RESOURCES_URL = "#/resources";
export const resourceUrl = (resourceId: string): string => `${RESOURCES_URL}/${resourceId}`;
export const CODE_URL = "#/code";
