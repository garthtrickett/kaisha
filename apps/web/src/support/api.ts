/** Everything the support page can ask the server for. Customers have no other way in. */
import { AttachmentResponse, SupportConfig, SupportHome, SupportThread, type Attachment } from "@kaisha/protocol";
import { z } from "zod";

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T extends z.ZodType>(path: string, schema: T, body?: unknown, file?: File): Promise<z.infer<T>> {
  const res = await fetch(`/api/support${path}`, {
    method: body === undefined && !file ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: file ?? (body === undefined ? undefined : JSON.stringify(body)),
  }).catch(() => {
    throw new RequestError(0, "Can't connect. Check your internet and try again.");
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const problem = z.object({ error: z.string() }).safeParse(data);
    throw new RequestError(res.status, problem.success ? problem.data.error : "Something went wrong. Try again in a minute.");
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new RequestError(res.status, "Something went wrong. Try reloading the page.");
  return parsed.data;
}

export type Draft = Readonly<{ clientId: string; body: string; attachments: readonly Attachment[] }>;

const toRequest = ({ clientId, body, attachments }: Draft) => ({ clientId, body, attachmentIds: attachments.map((a) => a.id) });

const one = (id: string) => `/requests/${encodeURIComponent(id)}`;

export const api = {
  config: () => call("/config", SupportConfig),
  requestLink: (email: string) => call("/link", z.unknown(), { email }),
  verify: (token: string) => call("/verify", z.unknown(), { token }),
  logout: () => call("/logout", z.unknown(), {}),
  home: () => call("/requests", SupportHome),
  thread: (id: string) => call(one(id), SupportThread),
  /** Repeating either of these with the same `clientId` never sends twice. */
  ask: (draft: Draft) => call("/requests", SupportThread, toRequest(draft)),
  add: (id: string, draft: Draft) => call(`${one(id)}/messages`, SupportThread, toRequest(draft)),
  upload: async (file: File) => (await call(`/files?name=${encodeURIComponent(file.name)}`, AttachmentResponse, undefined, file)).attachment,
  fileUrl: (file: Attachment) => `/api/support/files/${encodeURIComponent(file.id)}`,
};
