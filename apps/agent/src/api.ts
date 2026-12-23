/** The little of Kaisha's API this agent uses. */
import {
  Inbox,
  IssueResponse,
  MessagePage,
  MessageResponse,
  Snapshot,
  SupportMessagesResponse,
  type InboxItem,
  type IssuePatch,
  type Message,
  type NewIssue,
} from "@kaisha/protocol";
import { z } from "zod";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Fetch = (path: string, init: RequestInit) => Response | Promise<Response>;

export function createApi(fetchPath: Fetch, key: string) {
  async function request(path: string, method = "GET", body?: unknown): Promise<Response> {
    const res = await fetchPath(path, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(70_000),
    });
    if (!res.ok) throw new ApiError(res.status, `${method} ${path}: ${res.status} ${await res.text()}`);
    return res;
  }
  const call = async <T extends z.ZodType>(path: string, schema: T, method = "GET", body?: unknown): Promise<z.infer<T>> =>
    schema.parse(await (await request(path, method, body)).json());
  const conversation = (id: string) => `/api/customers/conversations/${id}`;

  return {
    snapshot: () => call("/api/snapshot", Snapshot),
    inbox: (waitSeconds: number) => call(`/api/inbox?wait=${waitSeconds}`, Inbox),
    /** Does nothing if something newer has happened, so that gets its own turn. */
    mark: (item: InboxItem, state: "read" | "done") => call(`/api/inbox/${item.id}`, z.unknown(), "PATCH", { state, at: item.at }),
    recent: async (channelId: string, limit: number): Promise<Message[]> =>
      (await call(`/api/channels/${channelId}/messages?limit=${limit}`, MessagePage)).messages,
    thread: async (channelId: string, rootId: string): Promise<Message[]> => {
      const { message } = await call(`/api/messages/${rootId}`, MessageResponse);
      return [message, ...(await call(`/api/channels/${channelId}/messages?parentId=${rootId}`, MessagePage)).messages];
    },
    say: (channelId: string, body: string, parentId: string | null, clientId: string) =>
      call(`/api/channels/${channelId}/messages`, z.unknown(), "POST", { body, parentId, clientId }),
    support: async (id: string) => (await call(`${conversation(id)}/messages`, SupportMessagesResponse)).messages,
    /** A JPEG, in base64. */
    picture: async (fileId: string): Promise<string> =>
      Buffer.from(await (await request(`/api/files/${fileId}/picture`)).arrayBuffer()).toString("base64"),
    note: (id: string, body: string, clientId: string) =>
      call(`${conversation(id)}/messages`, z.unknown(), "POST", { kind: "note", body, clientId }),
    draft: (id: string, body: string) => call(`${conversation(id)}/draft`, z.unknown(), "PUT", { body }),
    openIssue: async (issue: NewIssue) => (await call("/api/issues", IssueResponse, "POST", issue)).issue,
    updateIssue: (id: string, patch: IssuePatch) => call(`/api/issues/${id}`, z.unknown(), "PATCH", patch),
  };
}
export type Api = ReturnType<typeof createApi>;
