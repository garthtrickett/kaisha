/**
 * The pure SAM model: state, the proposals that change it, `present` (the only
 * way state changes), selectors (what views read) and `nextActions` (effects
 * the shell should run for a given state). No I/O in this file.
 */
import type { Channel, Message, MessagePage, ServerEvent, Snapshot, User } from "@kaisha/protocol";

export type Status = "loading" | "signed-out" | "connecting" | "online" | "offline";

/** A message the user sent that the server hasn't confirmed yet. */
export type PendingMessage = Readonly<{
  clientId: string;
  channelId: string;
  parentId: string | null;
  authorId: string;
  body: string;
  createdAt: number;
  /** queued: waiting to be sent; sending: request in flight; failed: needs the user. */
  state: "queued" | "sending" | "failed";
  error: string | null;
}>;

export type Timeline = Readonly<{
  /** Top-level message ids, oldest first. */
  ids: readonly string[];
  hasMore: boolean;
}>;

export type State = Readonly<{
  status: Status;
  me: User | null;
  /** Last applied event; null until the first snapshot. */
  seq: number | null;
  /** An event arrived out of order; the shell should reconnect from `seq`. */
  needsCatchUp: boolean;
  users: Readonly<Record<string, User>>;
  channels: Readonly<Record<string, Channel>>;
  /** Every known message, top-level and replies. */
  messages: Readonly<Record<string, Message>>;
  /** Loaded channel timelines. */
  timelines: Readonly<Record<string, Timeline>>;
  /** Loaded thread reply ids, oldest first, keyed by parent id. */
  threads: Readonly<Record<string, readonly string[]>>;
  outbox: readonly PendingMessage[];
  /** Messages from others in channels not being viewed. Local to this session. */
  unread: Readonly<Record<string, number>>;
  activeChannelId: string | null;
  openThreadId: string | null;
}>;

export const initialState: State = {
  status: "loading",
  me: null,
  seq: null,
  needsCatchUp: false,
  users: {},
  channels: {},
  messages: {},
  timelines: {},
  threads: {},
  outbox: [],
  unread: {},
  activeChannelId: null,
  openThreadId: null,
};

export type Proposal =
  | { type: "signed-out" }
  | { type: "status"; status: "connecting" | "online" | "offline" }
  | { type: "snapshot"; snapshot: Snapshot }
  | { type: "event"; seq: number; event: ServerEvent }
  | { type: "page"; channelId: string; page: MessagePage; older: boolean }
  | { type: "thread"; parentId: string; messages: readonly Message[] }
  /** A message confirmed directly by an HTTP response. */
  | { type: "message"; message: Message }
  | { type: "channel"; channel: Channel }
  | { type: "channel.opened"; channelId: string }
  | { type: "thread.opened"; parentId: string }
  | { type: "thread.closed" }
  | { type: "send.queued"; pending: PendingMessage }
  | { type: "send.started"; clientId: string }
  /** Network trouble: back to the queue, sent again once online. */
  | { type: "send.requeued"; clientId: string }
  | { type: "send.failed"; clientId: string; error: string }
  | { type: "send.discarded"; clientId: string };

export function present(state: State, p: Proposal): State {
  switch (p.type) {
    case "signed-out":
      return { ...initialState, status: "signed-out" };

    case "status":
      if (p.status === state.status) return state;
      // A fresh connection resumes from `seq`, which resolves any gap.
      return { ...state, status: p.status, needsCatchUp: p.status === "connecting" ? false : state.needsCatchUp };

    case "snapshot":
      return {
        ...state,
        me: p.snapshot.me,
        seq: p.snapshot.seq,
        needsCatchUp: false,
        users: byId(p.snapshot.users),
        channels: byId(p.snapshot.channels),
      };

    case "event":
      if (state.seq === null || p.seq <= state.seq) return state; // duplicate or pre-snapshot
      if (p.seq !== state.seq + 1) return { ...state, needsCatchUp: true };
      return { ...applyEvent(state, p.event), seq: p.seq };

    case "page": {
      const existing = state.timelines[p.channelId];
      const merged = mergeMessages(state, p.page.messages);
      return {
        ...merged,
        timelines: {
          ...state.timelines,
          [p.channelId]: {
            ids: unionSorted(existing?.ids ?? [], p.page.messages.map((m) => m.id)),
            // Only an older page says anything about what lies further back.
            hasMore: p.older || !existing ? p.page.hasMore : existing.hasMore,
          },
        },
      };
    }

    case "thread": {
      const merged = mergeMessages(state, p.messages);
      return {
        ...merged,
        threads: {
          ...state.threads,
          [p.parentId]: unionSorted(state.threads[p.parentId] ?? [], p.messages.map((m) => m.id)),
        },
      };
    }

    case "message":
      return acceptMessage(state, p.message);

    case "channel":
      return applyEvent(state, { type: "channel.created", channel: p.channel });

    case "channel.opened":
      return {
        ...state,
        activeChannelId: p.channelId,
        openThreadId: p.channelId === state.activeChannelId ? state.openThreadId : null,
        unread: { ...state.unread, [p.channelId]: 0 },
      };

    case "thread.opened":
      return { ...state, openThreadId: p.parentId };

    case "thread.closed":
      return { ...state, openThreadId: null };

    case "send.queued":
      return { ...state, outbox: [...state.outbox, p.pending] };

    case "send.started":
      return updatePending(state, p.clientId, { state: "sending", error: null });

    case "send.requeued":
      return updatePending(state, p.clientId, { state: "queued", error: null });

    case "send.failed":
      return updatePending(state, p.clientId, { state: "failed", error: p.error });

    case "send.discarded":
      return { ...state, outbox: state.outbox.filter((m) => m.clientId !== p.clientId) };
  }
}

function applyEvent(state: State, event: ServerEvent): State {
  switch (event.type) {
    case "user.joined":
    case "user.updated":
      return {
        ...state,
        me: event.user.id === state.me?.id ? event.user : state.me,
        users: { ...state.users, [event.user.id]: event.user },
      };
    case "channel.created":
      return { ...state, channels: { ...state.channels, [event.channel.id]: event.channel } };
    case "message.created":
      return acceptMessage(state, event.message);
  }
}

/** Adds a message once, however many times it arrives (HTTP response, live event, page). */
function acceptMessage(state: State, m: Message): State {
  const outbox = m.clientId
    ? state.outbox.filter((p) => !(p.clientId === m.clientId && p.authorId === m.authorId))
    : state.outbox;
  const known = state.messages[m.id];
  const messages = { ...state.messages, [m.id]: known ? mergeMessage(known, m) : m };
  if (known) return { ...state, messages, outbox };

  if (m.parentId) {
    const parent = messages[m.parentId];
    const thread = state.threads[m.parentId];
    return {
      ...state,
      outbox,
      messages: parent ? { ...messages, [parent.id]: { ...parent, replyCount: parent.replyCount + 1 } } : messages,
      threads: thread ? { ...state.threads, [m.parentId]: insertSorted(thread, m.id) } : state.threads,
    };
  }

  const timeline = state.timelines[m.channelId];
  const countsAsUnread = m.authorId !== state.me?.id && m.channelId !== state.activeChannelId;
  return {
    ...state,
    outbox,
    messages,
    timelines: timeline
      ? { ...state.timelines, [m.channelId]: { ...timeline, ids: insertSorted(timeline.ids, m.id) } }
      : state.timelines,
    unread: countsAsUnread
      ? { ...state.unread, [m.channelId]: (state.unread[m.channelId] ?? 0) + 1 }
      : state.unread,
  };
}

function mergeMessages(state: State, incoming: readonly Message[]): State {
  const messages = { ...state.messages }; // local copy; mutation stays inside this function
  for (const m of incoming) {
    const known = messages[m.id];
    messages[m.id] = known ? mergeMessage(known, m) : m;
  }
  return { ...state, messages };
}

/**
 * A page may have been read before a reply we already counted. Reply counts
 * only grow (there are no deletes yet), so the larger one is the newest.
 */
const mergeMessage = (known: Message, incoming: Message): Message => ({
  ...incoming,
  replyCount: Math.max(known.replyCount, incoming.replyCount),
});

function updatePending(state: State, clientId: string, patch: Partial<PendingMessage>): State {
  if (!state.outbox.some((m) => m.clientId === clientId)) return state;
  return { ...state, outbox: state.outbox.map((m) => (m.clientId === clientId ? { ...m, ...patch } : m)) };
}

const byId = <T extends { id: string }>(items: readonly T[]): Record<string, T> =>
  Object.fromEntries(items.map((i) => [i.id, i]));

/** Ids are time-sortable strings, so string order is creation order. */
function insertSorted(ids: readonly string[], id: string): readonly string[] {
  if (ids.length === 0 || id > ids[ids.length - 1]!) return [...ids, id];
  return unionSorted(ids, [id]);
}

function unionSorted(a: readonly string[], b: readonly string[]): readonly string[] {
  return [...new Set([...a, ...b])].sort();
}

// --- Selectors ---

export type TimelineItem = Message | PendingMessage;

export const isPending = (item: TimelineItem): item is PendingMessage => "state" in item;

export const itemKey = (item: TimelineItem): string => (isPending(item) ? `pending:${item.clientId}` : item.id);

export const selectChannels = (s: State): readonly Channel[] =>
  Object.values(s.channels).sort((a, b) => a.name.localeCompare(b.name));

export const selectActiveChannel = (s: State): Channel | null =>
  (s.activeChannelId && s.channels[s.activeChannelId]) || null;

/** Confirmed messages followed by this channel's pending sends. */
export function selectTimeline(s: State, channelId: string): readonly TimelineItem[] {
  const confirmed = (s.timelines[channelId]?.ids ?? []).map((id) => s.messages[id]!);
  const pending = s.outbox.filter((p) => p.channelId === channelId && p.parentId === null);
  return pending.length ? [...confirmed, ...pending] : confirmed;
}

export function selectThread(s: State, parentId: string): readonly TimelineItem[] {
  const confirmed = (s.threads[parentId] ?? []).map((id) => s.messages[id]!);
  const pending = s.outbox.filter((p) => p.parentId === parentId);
  return pending.length ? [...confirmed, ...pending] : confirmed;
}

export const selectOpenThreadParent = (s: State): Message | null =>
  (s.openThreadId && s.messages[s.openThreadId]) || null;

// --- Next actions ---

export type Effect =
  | { kind: "catch-up" }
  | { kind: "load-latest"; channelId: string }
  | { kind: "load-thread"; channelId: string; parentId: string }
  | { kind: "send"; clientId: string };

export const effectKey = (e: Effect): string =>
  e.kind === "catch-up"
    ? "catch-up"
    : e.kind === "load-latest"
      ? `latest:${e.channelId}`
      : e.kind === "load-thread"
        ? `thread:${e.parentId}`
        : `send:${e.clientId}`;

/** What the shell should do next, given this state. Network effects wait until online. */
export function nextActions(s: State): readonly Effect[] {
  if (s.status !== "online") return [];
  const effects: Effect[] = [];
  if (s.needsCatchUp) effects.push({ kind: "catch-up" });
  if (s.activeChannelId && !s.timelines[s.activeChannelId]) {
    effects.push({ kind: "load-latest", channelId: s.activeChannelId });
  }
  const parent = selectOpenThreadParent(s);
  if (parent && !s.threads[parent.id]) {
    effects.push({ kind: "load-thread", channelId: parent.channelId, parentId: parent.id });
  }
  // One send at a time, oldest first, so messages arrive in the order they were written.
  const nextSend = s.outbox.find((p) => p.state === "queued");
  if (nextSend && !s.outbox.some((p) => p.state === "sending")) {
    effects.push({ kind: "send", clientId: nextSend.clientId });
  }
  return effects;
}
