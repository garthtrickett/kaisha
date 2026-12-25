/**
 * The impure shell around the model: HTTP, the WebSocket, timers and ids.
 * Actions do I/O and hand results to `present`. After every state change the
 * shell runs whatever `nextActions` asks for.
 */
import {
  AlertsResponse,
  AgentResponse,
  AgentsResponse,
  CodeChangeResponse,
  GitHubSetup,
  GitHubStatus,
  AttachmentResponse,
  AuthConfig,
  ChannelResponse,
  CompanyResponse,
  ContactResponse,
  ConversationResponse,
  CustomerResponse,
  InboxItemResponse,
  IssueResponse,
  JoinCallResponse,
  MailThreadResponse,
  MailThreadsResponse,
  MentionsResponse,
  MessagePage,
  MessageResponse,
  NewKeyResponse,
  PushKeyResponse,
  ResourceResponse,
  SearchResponse,
  Snapshot,
  SupportMessageResponse,
  SupportMessagesResponse,
  SyncFrame,
  UserResponse,
  type Agent,
  type AgentAccess,
  type Attachment,
  type Channel,
  type Contact,
  type ContactPatch,
  type ConversationStatus,
  type InboxItem,
  type InboxState,
  type Issue,
  type IssuePatch,
  type MailMessage,
  type NamedIn,
  type NewCustomer,
  type NewIssue,
  type OutgoingMail,
  type Message,
  type PushSubscriptionRequest,
  type Resource,
} from "@kaisha/protocol";
import { z } from "zod";
import {
  effectKey,
  initialState,
  nextActions,
  present,
  type Change,
  type Confirmed,
  type Effect,
  type PendingAnswer,
  type PendingMessage,
  type Proposal,
  type State,
} from "./model";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ClientOptions {
  /** Origin for HTTP calls. Defaults to same origin. */
  baseUrl?: string;
  /** WebSocket URL without query. Defaults to /ws on the current origin. */
  wsUrl?: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  newClientId?: () => string;
  now?: () => number;
}

const PAGE_SIZE = 50;
/** How long a pause in typing takes before what was written is saved. */
const PAUSE_MS = 800;
const RETRY_MS = 3000;
const enc = encodeURIComponent;

export class KaishaClient {
  private state: State = initialState;
  private readonly listeners = new Set<() => void>();
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  /** Background work that failed for a non-network reason; retried after the next reconnect. */
  private readonly failed = new Set<string>();
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private stopped = false;

  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WS: typeof WebSocket;
  private readonly wsUrl: string | undefined;
  private readonly newClientId: () => string;
  private readonly now: () => number;

  constructor(opts: ClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? "";
    this.fetchImpl = opts.fetch ?? fetch.bind(globalThis);
    this.WS = opts.WebSocket ?? WebSocket;
    this.wsUrl = opts.wsUrl;
    this.newClientId = opts.newClientId ?? (() => crypto.randomUUID());
    this.now = opts.now ?? Date.now;
  }

  // --- Store interface (fits React's useSyncExternalStore) ---

  getState = (): State => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private present(p: Proposal): void {
    const next = present(this.state, p);
    if (next === this.state) return;
    if (next.status === "online" && this.state.status !== "online") this.failed.clear();
    this.state = next;
    for (const l of this.listeners) l();
    this.runNextActions();
  }

  private runNextActions(): void {
    for (const effect of nextActions(this.state)) {
      const key = effectKey(effect);
      if (this.inFlight.has(key) || this.failed.has(key)) continue;
      this.inFlight.add(key);
      this.run(effect)
        .catch((err: unknown) => {
          if (isNetworkError(err)) this.connectionTrouble();
          else if (effect.kind !== "send") this.failed.add(key); // failed sends wait for the user
        })
        .finally(() => {
          this.inFlight.delete(key);
        });
    }
  }

  private async run(effect: Effect): Promise<void> {
    switch (effect.kind) {
      case "load-latest":
        return this.loadPage(effect.channelId, null);
      case "load-thread":
        return this.loadThread(effect.channelId, effect.parentId);
      case "mark-read":
        await this.api(`/api/channels/${enc(effect.channelId)}/read`, z.unknown(), { method: "POST" });
        return this.present({ type: "channel.read", channelId: effect.channelId });
      case "read-item": {
        const { item } = await this.requestInbox(effect.itemId, effect.at, "read");
        return this.present({ type: "inbox", item });
      }
      case "load-mail": {
        const { messages } = await this.api(`/api/mail/threads/${enc(effect.threadId)}`, MailThreadResponse).catch(
          (err: unknown) => {
            if (err instanceof ApiError && err.status === 404) return { messages: [] }; // deleted in Gmail
            throw err;
          },
        );
        return this.present({ type: "mail", threadId: effect.threadId, messages });
      }
      case "read-mail":
        await this.api(`/api/mail/threads/${enc(effect.threadId)}/read`, z.unknown(), { method: "POST" });
        return this.present({ type: "mail.read", threadId: effect.threadId });
      case "load-support":
        return this.loadSupport(effect.conversationId);
      case "save-resource":
        return this.saveResource(effect.resourceId);
      case "send":
        return this.send(effect.clientId);
      case "change":
        return this.sendChange(effect.id);
    }
  }

  private async loadPage(channelId: string, before: string | null, limit = PAGE_SIZE): Promise<void> {
    const cursor = before ? `&before=${enc(before)}` : "";
    const page = await this.api(`/api/channels/${enc(channelId)}/messages?limit=${limit}${cursor}`, MessagePage);
    this.present({ type: "page", channelId, page, older: before !== null });
  }

  private async loadThread(channelId: string, parentId: string): Promise<void> {
    const page = await this.api(`/api/channels/${enc(channelId)}/messages?parentId=${enc(parentId)}`, MessagePage);
    this.present({ type: "thread", parentId, messages: page.messages });
  }

  private async loadSupport(conversationId: string): Promise<void> {
    const { messages } = await this.api(`/api/customers/conversations/${enc(conversationId)}/messages`, SupportMessagesResponse);
    this.present({ type: "support", conversationId, messages });
  }

  // --- Lifecycle actions ---

  async start(): Promise<void> {
    this.stopped = false;
    try {
      await this.loadSnapshot();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return this.present({ type: "signed-out" });
      this.present({ type: "status", status: "offline" });
      return this.scheduleReconnect();
    }
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  async devLogin(name: string): Promise<void> {
    await this.api("/api/auth/dev-login", UserResponse, { method: "POST", body: { name } });
    await this.start();
  }

  authConfig(): Promise<AuthConfig> {
    return this.api("/api/auth/config", AuthConfig);
  }

  /** Emails a sign-in link, if the address belongs to the team. */
  async requestLink(email: string): Promise<void> {
    await this.api("/api/auth/link", z.unknown(), { method: "POST", body: { email } });
  }

  async verifyLink(token: string): Promise<void> {
    await this.api("/api/auth/verify", UserResponse, { method: "POST", body: { token } });
    this.stop(); // the link may belong to a different account than the current session
    this.present({ type: "signed-out" });
    await this.start();
  }

  async rename(name: string): Promise<void> {
    await this.api("/api/me", UserResponse, { method: "POST", body: { name } });
  }

  async logout(): Promise<void> {
    this.stop();
    await this.api("/api/auth/logout", z.unknown(), { method: "POST" }).catch(() => {});
    this.present({ type: "signed-out" });
  }

  // --- UI actions ---

  /** Null when no conversation is on screen. */
  openChannel(channelId: string | null): void {
    this.present({ type: "channel.opened", channelId });
  }

  /** Null when no email is on screen. */
  openMail(threadId: string | null): void {
    this.present({ type: "mail.opened", threadId });
  }

  /** Null when no support conversation is on screen. */
  openConversation(conversationId: string | null): void {
    this.present({ type: "support.opened", conversationId });
  }

  /** Null when no resource is on screen. */
  openResource(resourceId: string | null): void {
    this.present({ type: "resource.opened", resourceId });
  }

  openThread(parentId: string): void {
    this.present({ type: "thread.opened", parentId });
  }

  closeThread(): void {
    this.present({ type: "thread.closed" });
  }

  async loadOlder(channelId: string): Promise<void> {
    const timeline = this.state.timelines[channelId];
    const first = timeline?.ids[0];
    if (first && timeline.hasMore) await this.loadPage(channelId, first);
  }

  /** Opens a message wherever it is, loading history back to it and opening its thread if it's a reply. */
  async showMessage(channelId: string, messageId: string): Promise<void> {
    this.openChannel(channelId);
    const message =
      this.state.messages[messageId] ?? (await this.api(`/api/messages/${enc(messageId)}`, MessageResponse)).message;
    const rootId = message.parentId ?? message.id;
    if (!this.state.timelines[channelId]) await this.loadPage(channelId, null, 100);
    for (;;) {
      const timeline = this.state.timelines[channelId];
      const first = timeline?.ids[0];
      if (!first || !timeline.hasMore || first <= rootId) break;
      await this.loadPage(channelId, first, 100);
    }
    if (this.state.activeChannelId !== channelId) return; // the user moved on meanwhile
    if (message.parentId) this.openThread(message.parentId);
    this.present({ type: "target", messageId });
  }

  clearTarget(): void {
    this.present({ type: "target", messageId: null });
  }

  setFocused(focused: boolean): void {
    this.present({ type: "focus", focused });
  }

  notify(text: string | null): void {
    this.present({ type: "notice", text });
  }

  /** Optimistic: the message shows immediately and is sent (and retried) in the background. */
  sendMessage(
    channelId: string,
    body: string,
    parentId: string | null = null,
    attachments: readonly Attachment[] = [],
  ): void {
    const me = this.state.me;
    const text = body.trim();
    if (!me || (!text && !attachments.length)) return;
    this.present({
      type: "send.queued",
      pending: {
        clientId: this.newClientId(),
        channelId,
        parentId,
        authorId: me.id,
        body: text,
        attachments,
        createdAt: this.now(),
        state: "queued",
        error: null,
      },
    });
  }

  /** Answers a customer, who is emailed too, or leaves a note only the team sees. Optimistic, like `sendMessage`. */
  answer(conversationId: string, kind: "reply" | "note", body: string, fromDraft = false, attachments: readonly Attachment[] = []): void {
    const me = this.state.me;
    const text = body.trim();
    if (!me || (!text && !attachments.length)) return;
    this.present({
      type: "send.queued",
      pending: {
        clientId: this.newClientId(),
        conversationId,
        kind,
        fromDraft,
        attachments,
        authorId: me.id,
        body: text,
        createdAt: this.now(),
        state: "queued",
        error: null,
      },
    });
  }

  retrySend(clientId: string): void {
    this.present({ type: "send.requeued", clientId });
  }

  discardSend(clientId: string): void {
    this.present({ type: "send.discarded", clientId });
  }

  // Changes to existing things: shown immediately, undone with a notice if the server refuses.

  editMessage(messageId: string, body: string): void {
    const text = body.trim();
    if (text && text !== this.state.messages[messageId]?.body) this.change({ kind: "edit-message", messageId, body: text });
  }

  deleteMessage(messageId: string): void {
    this.change({ kind: "delete-message", messageId });
  }

  react(messageId: string, emoji: string, on: boolean): void {
    this.change({ kind: "react", messageId, emoji, on });
  }

  updateIssue(issueId: string, patch: IssuePatch): void {
    this.change({ kind: "update-issue", issueId, patch });
  }

  setConversationStatus(conversationId: string, status: ConversationStatus): void {
    this.change({ kind: "update-conversation", conversationId, status });
  }

  discardDraft(conversationId: string): void {
    this.change({ kind: "discard-draft", conversationId });
  }

  updateInbox(item: InboxItem, state: InboxState): void {
    this.change({ kind: "update-inbox", itemId: item.id, at: item.at, state });
  }

  setAlert(channelId: string, on: boolean): void {
    this.change({ kind: "set-alert", channelId, on });
  }

  async createResource(title: string): Promise<Resource> {
    const { resource } = await this.api("/api/resources", ResourceResponse, { method: "POST", body: { title } });
    this.present({ type: "resource", resource });
    return resource;
  }

  renameResource(resourceId: string, title: string): void {
    this.change({ kind: "rename-resource", resourceId, title });
  }

  /** Takes in what's being typed, and saves it once there's a pause. */
  writeResource(resourceId: string, body: string): void {
    this.present({ type: "resource.typed", resourceId, body });
    if (this.state.unsaved[resourceId]?.state === "typing") this.saveSoon(resourceId, PAUSE_MS);
  }

  /** Doesn't wait for the pause. For something stuck this is trying again, over whatever is there now. */
  saveNow(resourceId: string): void {
    clearTimeout(this.saveTimers.get(resourceId));
    this.present({ type: "resource.due", resourceId });
  }

  /** Goes back to what's saved. */
  discardUnsaved(resourceId: string): void {
    this.present({ type: "resource.discarded", resourceId });
  }

  async removeResource(resourceId: string): Promise<void> {
    await this.api(`/api/resources/${enc(resourceId)}`, z.unknown(), { method: "DELETE" });
    this.present({ type: "resource.removed", resourceId });
  }

  private change(change: Change): void {
    this.present({ type: "change.queued", id: this.newClientId(), change });
  }

  async createChannel(name: string): Promise<Channel> {
    const { channel } = await this.api("/api/channels", ChannelResponse, { method: "POST", body: { name } });
    this.present({ type: "channel", channel });
    return channel;
  }

  async openDm(userId: string): Promise<Channel> {
    const { channel } = await this.api("/api/dms", ChannelResponse, { method: "POST", body: { userId } });
    this.present({ type: "channel", channel });
    return channel;
  }

  /** Starts the call in a channel, or joins the one there is. Returns how to connect to it. */
  async joinCall(channelId: string): Promise<JoinCallResponse> {
    const joined = await this.api(`/api/channels/${enc(channelId)}/call`, JoinCallResponse, { method: "POST" });
    this.present({ type: "call", call: joined.call });
    return joined;
  }

  /** Hangs up, or turns down a call that's ringing. */
  async leaveCall(callId: string): Promise<void> {
    await this.api(`/api/calls/${enc(callId)}/leave`, z.unknown(), { method: "POST" });
  }

  async createIssue(input: NewIssue): Promise<Issue> {
    const { issue } = await this.api("/api/issues", IssueResponse, { method: "POST", body: input });
    this.present({ type: "issue", issue });
    return issue;
  }

  async addCustomer(customer: NewCustomer): Promise<void> {
    const { company, contact } = await this.api("/api/customers", CustomerResponse, { method: "POST", body: customer });
    this.present({ type: "company", company });
    this.present({ type: "contact", contact });
  }

  async renameCompany(companyId: string, name: string): Promise<void> {
    const { company } = await this.api(`/api/customers/companies/${enc(companyId)}`, CompanyResponse, {
      method: "PATCH",
      body: { name },
    });
    this.present({ type: "company", company });
  }

  async updateContact(contactId: string, patch: ContactPatch): Promise<void> {
    const { contact } = await this.api(`/api/customers/contacts/${enc(contactId)}`, ContactResponse, {
      method: "PATCH",
      body: patch,
    });
    this.present({ type: "contact", contact });
  }

  /** Emails them where to ask for help. */
  async invite(contact: Contact): Promise<void> {
    await this.api(`/api/customers/contacts/${enc(contact.id)}/invite`, z.unknown(), { method: "POST" });
  }

  search(query: string): Promise<SearchResponse> {
    return this.api(`/api/search?q=${enc(query)}`, SearchResponse);
  }

  /** Where an issue ("KAI-1") or a customer ("company:<id>") is named, newest first. */
  async mentionsOf(of: string): Promise<readonly NamedIn[]> {
    return (await this.api(`/api/mentions?of=${enc(of)}`, MentionsResponse)).mentions;
  }

  /** Email conversations, newest first, from before `before` if given. */
  mailThreads(before?: number): Promise<MailThreadsResponse> {
    return this.api(`/api/mail/threads${before ? `?before=${before}` : ""}`, MailThreadsResponse);
  }

  /** Repeating a call with the same `clientId` never sends twice. */
  async sendMail(mail: OutgoingMail): Promise<void> {
    await this.api("/api/mail/send", z.unknown(), { method: "POST", body: mail });
  }

  mailAttachmentUrl(message: MailMessage, index: number): string {
    return `${this.baseUrl}/api/mail/messages/${enc(message.id)}/attachments/${index}`;
  }

  async upload(file: Blob & { name?: string }): Promise<Attachment> {
    const path = `/api/files?name=${enc(file.name ?? "file")}`;
    return (await this.api(path, AttachmentResponse, { method: "POST", file })).attachment;
  }

  /** Deletes a file someone sent with a customer request, for everyone and for good. */
  async deleteSupportFile(attachment: Attachment): Promise<void> {
    const { message } = await this.api(`/api/customers/files/${enc(attachment.id)}`, SupportMessageResponse, { method: "DELETE" });
    this.present({ type: "support.message", message });
  }

  fileUrl(attachment: Attachment): string {
    return `${this.baseUrl}/api/files/${enc(attachment.id)}`;
  }

  /** The user's own agents. */
  github(): Promise<GitHubStatus> {
    return this.api("/api/github", GitHubStatus);
  }

  connectGitHub(): Promise<GitHubSetup> {
    return this.api("/api/github/connect", GitHubSetup, { method: "POST" });
  }

  /** Waits for GitHub: whether it landed isn't ours to guess. */
  async land(id: string, landing: boolean): Promise<void> {
    const { change } = await this.api("/api/github/land", CodeChangeResponse, { method: "POST", body: { id, landing } });
    this.present({ type: "code", change });
  }

  async agents(): Promise<readonly Agent[]> {
    return (await this.api("/api/agents", AgentsResponse)).agents;
  }

  /** The key can't be read again later. */
  createAgent(name: string, access: AgentAccess): Promise<{ agent: Agent; key: string }> {
    return this.api("/api/agents", NewKeyResponse, { method: "POST", body: { name, access } });
  }

  async setAgentAccess(id: string, access: AgentAccess): Promise<Agent> {
    return (await this.api(`/api/agents/${enc(id)}`, AgentResponse, { method: "PATCH", body: { access } })).agent;
  }

  /** The old key stops working. */
  replaceAgentKey(id: string): Promise<{ agent: Agent; key: string }> {
    return this.api(`/api/agents/${enc(id)}/key`, NewKeyResponse, { method: "POST" });
  }

  async removeAgent(id: string): Promise<void> {
    await this.api(`/api/agents/${enc(id)}`, z.unknown(), { method: "DELETE" });
  }

  async pushKey(): Promise<string> {
    return (await this.api("/api/push/key", PushKeyResponse)).key;
  }

  async subscribePush(subscription: PushSubscriptionRequest): Promise<void> {
    await this.api("/api/push/subscribe", z.unknown(), { method: "POST", body: subscription });
  }

  async unsubscribePush(endpoint: string): Promise<void> {
    await this.api("/api/push/unsubscribe", z.unknown(), { method: "POST", body: { endpoint } });
  }

  // --- Internals ---

  private async send(clientId: string): Promise<void> {
    const pending = this.state.outbox.find((p) => p.clientId === clientId);
    if (!pending || pending.state !== "queued") return;
    this.present({ type: "send.started", clientId });
    try {
      if ("conversationId" in pending) await this.sendAnswer(pending);
      else await this.postMessage(pending);
    } catch (err) {
      // The server dedupes on clientId, so requeueing after a network error is safe.
      if (isNetworkError(err)) this.present({ type: "send.requeued", clientId });
      else this.present({ type: "send.failed", clientId, error: (err as Error).message });
      throw err;
    }
  }

  private async postMessage(p: PendingMessage): Promise<void> {
    const { message } = await this.api(`/api/channels/${enc(p.channelId)}/messages`, MessageResponse, {
      method: "POST",
      body: { body: p.body, parentId: p.parentId, clientId: p.clientId, attachmentIds: p.attachments.map((a) => a.id) },
    });
    this.present({ type: "message", message });
  }

  private async sendAnswer({ conversationId, kind, body, clientId, fromDraft, attachments }: PendingAnswer): Promise<void> {
    const { message } = await this.api(`/api/customers/conversations/${enc(conversationId)}/messages`, SupportMessageResponse, {
      method: "POST",
      body: { kind, body, clientId, fromDraft, attachmentIds: attachments.map((a) => a.id) },
    });
    this.present({ type: "support.message", message });
  }

  private saveSoon(resourceId: string, ms: number): void {
    clearTimeout(this.saveTimers.get(resourceId));
    const save = () => this.state.unsaved[resourceId]?.state === "typing" && this.present({ type: "resource.due", resourceId });
    this.saveTimers.set(resourceId, setTimeout(save, ms));
  }

  private async saveResource(resourceId: string): Promise<void> {
    const { body, basedOn } = this.state.unsaved[resourceId]!;
    this.present({ type: "resource.saving", resourceId });
    try {
      const path = `/api/resources/${enc(resourceId)}`;
      const { resource } = await this.api(path, ResourceResponse, { method: "PATCH", body: { text: { body, basedOn } } });
      this.present({ type: "resource.saved", resource, sent: body });
      if (this.state.unsaved[resourceId]) this.saveSoon(resourceId, PAUSE_MS);
    } catch (err) {
      if (!isNetworkError(err) && (err as ApiError).status < 500) {
        return this.present({ type: "resource.stuck", resourceId, problem: (err as Error).message });
      }
      // Saving the same text twice changes nothing, so trying again is safe.
      this.present({ type: "resource.retry", resourceId });
      this.saveSoon(resourceId, RETRY_MS);
      if (isNetworkError(err)) throw err;
    }
  }

  private async sendChange(id: string): Promise<void> {
    const pending = this.state.changes.find((c) => c.id === id);
    if (pending?.state !== "queued") return;
    this.present({ type: "change.started", id });
    try {
      this.present({ type: "change.settled", id, result: await this.requestChange(pending.change) });
    } catch (err) {
      // Every change sets a value rather than toggling it, so repeating one is safe.
      if (isNetworkError(err)) this.present({ type: "change.requeued", id });
      else {
        this.present({ type: "change.settled", id, result: null });
        this.notify((err as Error).message);
      }
      throw err;
    }
  }

  private requestChange(change: Change): Promise<Confirmed> {
    switch (change.kind) {
      case "edit-message":
        return this.api(`/api/messages/${enc(change.messageId)}`, MessageResponse, {
          method: "PATCH",
          body: { body: change.body },
        });
      case "delete-message":
        return this.api(`/api/messages/${enc(change.messageId)}`, MessageResponse, { method: "DELETE" });
      case "react":
        return this.api(`/api/messages/${enc(change.messageId)}/reactions/${enc(change.emoji)}`, MessageResponse, {
          method: change.on ? "PUT" : "DELETE",
        });
      case "update-issue":
        return this.api(`/api/issues/${enc(change.issueId)}`, IssueResponse, { method: "PATCH", body: change.patch });
      case "rename-resource":
        return this.api(`/api/resources/${enc(change.resourceId)}`, ResourceResponse, { method: "PATCH", body: { title: change.title } });
      case "update-conversation":
        return this.api(`/api/customers/conversations/${enc(change.conversationId)}`, ConversationResponse, {
          method: "PATCH",
          body: { status: change.status },
        });
      case "discard-draft":
        return this.api(`/api/customers/conversations/${enc(change.conversationId)}/draft`, ConversationResponse, { method: "DELETE" });
      case "update-inbox":
        return this.requestInbox(change.itemId, change.at, change.state);
      case "set-alert":
        return this.api(`/api/alerts/${enc(change.channelId)}`, AlertsResponse, { method: change.on ? "PUT" : "DELETE" });
    }
  }

  private requestInbox(itemId: string, at: number, state: InboxState): Promise<{ item: InboxItem }> {
    return this.api(`/api/inbox/${enc(itemId)}`, InboxItemResponse, { method: "PATCH", body: { state, at } });
  }

  private async api<T extends z.ZodType>(
    path: string,
    schema: T,
    init: { method?: string; body?: unknown; file?: Blob } = {},
  ): Promise<z.infer<T>> {
    const res = await this.fetchImpl(this.baseUrl + path, {
      method: init.method ?? "GET",
      headers: init.body === undefined ? undefined : { "content-type": "application/json" },
      body: init.file ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
      credentials: "same-origin",
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const problem = z.object({ error: z.string() }).safeParse(data);
      throw new ApiError(res.status, problem.success ? problem.data.error : `The server had a problem (${res.status})`);
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new ApiError(res.status, "The server sent something unexpected. Try reloading.");
    return parsed.data;
  }

  private async loadSnapshot(): Promise<void> {
    this.present({ type: "snapshot", snapshot: await this.api("/api/snapshot", Snapshot) });
  }

  /** The cursor couldn't be served: reload state, refetch what's loaded, then reconnect. */
  private async resync(): Promise<void> {
    try {
      await this.loadSnapshot();
      const s = this.state;
      await Promise.all([
        ...Object.keys(s.timelines).map((channelId) => this.loadPage(channelId, null)),
        ...Object.keys(s.threads).map((parentId) => {
          const channelId = s.messages[parentId]?.channelId;
          return channelId && this.loadThread(channelId, parentId);
        }),
        ...s.loadedConversations.map((id) => this.loadSupport(id)),
      ]);
      this.connect();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return this.present({ type: "signed-out" });
      this.present({ type: "status", status: "offline" });
      this.scheduleReconnect();
    }
  }

  private defaultWsUrl(): string {
    const loc = globalThis.location;
    return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}/ws`;
  }

  private connect(): void {
    if (this.stopped || this.state.seq === null) return;
    this.present({ type: "status", status: "connecting" });
    const socket = new this.WS(`${this.wsUrl ?? this.defaultWsUrl()}?after=${this.state.seq}`);
    this.socket = socket;
    let reset = false;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempts = 0;
      this.present({ type: "status", status: "online" });
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      let frame: SyncFrame;
      try {
        frame = SyncFrame.parse(JSON.parse(String(ev.data)));
      } catch {
        return;
      }
      if (frame.type === "reset") reset = true;
      else this.present({ type: "event", seq: frame.seq, event: frame.event });
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      this.present({ type: "status", status: "offline" });
      if (reset) void this.resync();
      else this.scheduleReconnect();
    };
  }

  /** An HTTP call couldn't reach the server: treat the socket as suspect too. */
  private connectionTrouble(): void {
    if (this.socket) this.socket.close();
    else this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(30_000, 500 * 2 ** this.attempts) * (0.5 + Math.random() / 2);
    this.attempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    if (this.state.seq === null) return this.start();
    // Check the session first: a browser can't see why a WebSocket upgrade failed.
    try {
      const { user } = await this.api("/api/me", UserResponse);
      if (user.id !== this.state.me?.id) return this.start();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return this.present({ type: "signed-out" });
      return this.scheduleReconnect();
    }
    this.connect();
  }
}

/** fetch rejects (rather than resolving with an error status) when the server can't be reached. */
const isNetworkError = (err: unknown): boolean => !(err instanceof ApiError);
