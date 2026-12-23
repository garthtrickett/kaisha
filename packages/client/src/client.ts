/**
 * The impure shell around the model: HTTP, the WebSocket, timers and ids.
 * Actions do I/O and hand results to `present`. After every state change the
 * shell runs whatever `nextActions` asks for.
 */
import {
  SyncFrame,
  type AuthConfig,
  type Channel,
  type Message,
  type MessagePage,
  type Snapshot,
  type User,
} from "@kaisha/protocol";
import {
  effectKey,
  initialState,
  nextActions,
  present,
  type Effect,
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
const enc = encodeURIComponent;

export class KaishaClient {
  private state: State = initialState;
  private readonly listeners = new Set<() => void>();
  private readonly inFlight = new Set<string>();
  /** Loads that failed for a non-network reason; retried after the next reconnect. */
  private readonly failedLoads = new Set<string>();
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
    if (next.status === "online" && this.state.status !== "online") this.failedLoads.clear();
    this.state = next;
    for (const l of this.listeners) l();
    this.runNextActions();
  }

  private runNextActions(): void {
    for (const effect of nextActions(this.state)) {
      const key = effectKey(effect);
      if (this.inFlight.has(key) || this.failedLoads.has(key)) continue;
      this.inFlight.add(key);
      this.run(effect)
        .catch((err: unknown) => {
          if (isNetworkError(err)) this.connectionTrouble();
          else if (effect.kind !== "send") this.failedLoads.add(key);
        })
        .finally(() => {
          this.inFlight.delete(key);
        });
    }
  }

  private async run(effect: Effect): Promise<void> {
    switch (effect.kind) {
      case "catch-up":
        this.reconnectNow();
        return;
      case "load-latest": {
        const page = await this.api<MessagePage>(
          `/api/channels/${enc(effect.channelId)}/messages?limit=${PAGE_SIZE}`,
        );
        this.present({ type: "page", channelId: effect.channelId, page, older: false });
        return;
      }
      case "load-thread": {
        const page = await this.api<MessagePage>(
          `/api/channels/${enc(effect.channelId)}/messages?parentId=${enc(effect.parentId)}`,
        );
        this.present({ type: "thread", parentId: effect.parentId, messages: page.messages });
        return;
      }
      case "send":
        return this.send(effect.clientId);
    }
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
    await this.api("/api/auth/dev-login", { method: "POST", body: { name } });
    await this.start();
  }

  authConfig(): Promise<AuthConfig> {
    return this.api<AuthConfig>("/api/auth/config");
  }

  /** Emails a sign-in link, if the address belongs to the team. */
  async requestLink(email: string): Promise<void> {
    await this.api("/api/auth/link", { method: "POST", body: { email } });
  }

  async verifyLink(token: string): Promise<void> {
    await this.api("/api/auth/verify", { method: "POST", body: { token } });
    this.stop(); // the link may belong to a different account than the current session
    this.present({ type: "signed-out" });
    await this.start();
  }

  async rename(name: string): Promise<void> {
    await this.api("/api/me", { method: "POST", body: { name } });
  }

  async logout(): Promise<void> {
    this.stop();
    await this.api("/api/auth/logout", { method: "POST" }).catch(() => {});
    this.present({ type: "signed-out" });
  }

  // --- UI actions ---

  openChannel(channelId: string): void {
    this.present({ type: "channel.opened", channelId });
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
    if (!first || !timeline.hasMore) return;
    const page = await this.api<MessagePage>(
      `/api/channels/${enc(channelId)}/messages?before=${enc(first)}&limit=${PAGE_SIZE}`,
    );
    this.present({ type: "page", channelId, page, older: true });
  }

  /** Optimistic: the message shows immediately and is sent (and retried) in the background. */
  sendMessage(channelId: string, body: string, parentId: string | null = null): void {
    const me = this.state.me;
    const text = body.trim();
    if (!me || !text) return;
    this.present({
      type: "send.queued",
      pending: {
        clientId: this.newClientId(),
        channelId,
        parentId,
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

  async createChannel(name: string): Promise<Channel> {
    const { channel } = await this.api<{ channel: Channel }>("/api/channels", {
      method: "POST",
      body: { name },
    });
    this.present({ type: "channel", channel });
    return channel;
  }

  // --- Internals ---

  private async send(clientId: string): Promise<void> {
    const pending = this.state.outbox.find((p) => p.clientId === clientId);
    if (!pending || pending.state !== "queued") return;
    this.present({ type: "send.started", clientId });
    try {
      const { message } = await this.api<{ message: Message }>(
        `/api/channels/${enc(pending.channelId)}/messages`,
        { method: "POST", body: { body: pending.body, parentId: pending.parentId, clientId } },
      );
      this.present({ type: "message", message });
    } catch (err) {
      // The server dedupes on clientId, so requeueing after a network error is safe.
      if (isNetworkError(err)) this.present({ type: "send.requeued", clientId });
      else this.present({ type: "send.failed", clientId, error: (err as Error).message });
      throw err;
    }
  }

  private async api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await this.fetchImpl(this.baseUrl + path, {
      method: init.method ?? "GET",
      headers: init.body === undefined ? undefined : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: "same-origin",
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
    return data as T;
  }

  private async loadSnapshot(): Promise<void> {
    this.present({ type: "snapshot", snapshot: await this.api<Snapshot>("/api/snapshot") });
  }

  /** The cursor couldn't be served: reload state, refetch what's loaded, then reconnect. */
  private async resync(): Promise<void> {
    try {
      await this.loadSnapshot();
      const s = this.state;
      await Promise.all([
        ...Object.keys(s.timelines).map(async (channelId) => {
          const page = await this.api<MessagePage>(
            `/api/channels/${enc(channelId)}/messages?limit=${PAGE_SIZE}`,
          );
          this.present({ type: "page", channelId, page, older: false });
        }),
        ...Object.keys(s.threads).map(async (parentId) => {
          const channelId = s.messages[parentId]?.channelId;
          if (!channelId) return;
          const page = await this.api<MessagePage>(
            `/api/channels/${enc(channelId)}/messages?parentId=${enc(parentId)}`,
          );
          this.present({ type: "thread", parentId, messages: page.messages });
        }),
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

  private reconnectNow(): void {
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.connect();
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
      const { user } = await this.api<{ user: User }>("/api/me");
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
