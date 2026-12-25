/**
 * The pure SAM model: state, the proposals that change it, `present` (the only
 * way state changes), selectors (what views read) and `nextActions` (effects
 * the shell should run for a given state). No I/O in this file.
 */
import {
  refName,
  type Attachment,
  type Call,
  type Channel,
  type CodeChange,
  type CodeRepo,
  type Company,
  type Contact,
  type Conversation,
  type ConversationStatus,
  type Ref,
  type InboxItem,
  type InboxState,
  type Issue,
  type IssuePatch,
  type MailMessage,
  type Message,
  type MessagePage,
  type Resource,
  type ServerEvent,
  type Snapshot,
  type SupportMessage,
  type Unread,
  type User,
} from "@kaisha/protocol";

export type Status = "loading" | "signed-out" | "connecting" | "online" | "offline";

type Pending = Readonly<{
  clientId: string;
  authorId: string;
  body: string;
  createdAt: number;
  /** queued: waiting to be sent; sending: request in flight; failed: needs the user. */
  state: "queued" | "sending" | "failed";
  error: string | null;
}>;

/** A message the user sent that the server hasn't confirmed yet. */
export type PendingMessage = Pending &
  Readonly<{ channelId: string; parentId: string | null; attachments: readonly Attachment[] }>;

/** The same for an answer to a customer, or a note about them. */
export type PendingAnswer = Pending & Readonly<{ conversationId: string; kind: "reply" | "note"; fromDraft: boolean; attachments: readonly Attachment[] }>;

/** A change to something that already exists, shown before the server confirms it. */
export type Change =
  | Readonly<{ kind: "edit-message"; messageId: string; body: string }>
  | Readonly<{ kind: "delete-message"; messageId: string }>
  | Readonly<{ kind: "react"; messageId: string; emoji: string; on: boolean }>
  | Readonly<{ kind: "update-issue"; issueId: string; patch: IssuePatch }>
  | Readonly<{ kind: "rename-resource"; resourceId: string; title: string }>
  | Readonly<{ kind: "update-conversation"; conversationId: string; status: ConversationStatus }>
  | Readonly<{ kind: "discard-draft"; conversationId: string }>
  /** `at` is the activity the user had seen; anything newer cancels the change. */
  | Readonly<{ kind: "update-inbox"; itemId: string; at: number; state: InboxState }>
  | Readonly<{ kind: "set-alert"; channelId: string; on: boolean }>;

export type PendingChange = Readonly<{ id: string; change: Change; state: "queued" | "sending" }>;

/** A resource's text that isn't saved yet. It's typed all the time, so it waits for a pause instead of queueing each change. */
export type Unsaved = Readonly<{
  body: string;
  /** The version this was changed from. */
  basedOn: number;
  /** due: to be saved now; stuck: the server refused, so the user decides. */
  state: "typing" | "due" | "saving" | "stuck";
  problem: string | null;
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
  users: Readonly<Record<string, User>>;
  channels: Readonly<Record<string, Channel>>;
  /** Every known message, top-level and replies. */
  messages: Readonly<Record<string, Message>>;
  /** Loaded channel timelines. */
  timelines: Readonly<Record<string, Timeline>>;
  /** Loaded thread reply ids, oldest first, keyed by parent id. */
  threads: Readonly<Record<string, readonly string[]>>;
  issues: Readonly<Record<string, Issue>>;
  inbox: Readonly<Record<string, InboxItem>>;
  /** The user's connected email address. */
  mailbox: string | null;
  /** Branches and commits, by which issues they're for. */
  code: Readonly<Record<string, CodeChange>>;
  /** The repositories the team works in, by name. */
  repos: Readonly<Record<string, CodeRepo>>;
  /** Loaded email conversations, oldest message first. */
  mail: Readonly<Record<string, readonly MailMessage[]>>;
  /** Loaded conversations that have changed on the server since. */
  staleMail: readonly string[];
  /** Grows whenever email arrives or changes, so lists know to reload. */
  mailRevision: number;
  openMailId: string | null;
  companies: Readonly<Record<string, Company>>;
  contacts: Readonly<Record<string, Contact>>;
  conversations: Readonly<Record<string, Conversation>>;
  /** Every known support message, and which conversations are complete. */
  supportMessages: Readonly<Record<string, SupportMessage>>;
  loadedConversations: readonly string[];
  openConversationId: string | null;
  openResourceId: string | null;
  resources: Readonly<Record<string, Resource>>;
  unsaved: Readonly<Record<string, Unsaved>>;
  outbox: readonly (PendingMessage | PendingAnswer)[];
  /** Laid over confirmed data by the selectors, oldest first. */
  changes: readonly PendingChange[];
  unread: Readonly<Record<string, Unread>>;
  /** The channels that ring the user's phone, or null if theirs can't be rung. */
  alerts: readonly string[] | null;
  /** Calls by id, also ones that ended meanwhile, or null where nobody can be called. */
  calls: Readonly<Record<string, Call>> | null;
  /** The channel, conversation or issue discussion on screen. */
  activeChannelId: string | null;
  openThreadId: string | null;
  /** A message to scroll to, from a search result, link or notification. */
  targetId: string | null;
  /** Whether the user is looking at the app; only then do messages count as read. */
  focused: boolean;
  /** Something that went wrong, to show the user. */
  notice: string | null;
}>;

export const initialState: State = {
  status: "loading",
  me: null,
  seq: null,
  users: {},
  channels: {},
  messages: {},
  timelines: {},
  threads: {},
  issues: {},
  inbox: {},
  mailbox: null,
  code: {},
  repos: {},
  mail: {},
  staleMail: [],
  mailRevision: 0,
  openMailId: null,
  companies: {},
  contacts: {},
  conversations: {},
  supportMessages: {},
  loadedConversations: [],
  openConversationId: null,
  openResourceId: null,
  resources: {},
  unsaved: {},
  outbox: [],
  changes: [],
  unread: {},
  alerts: null,
  calls: null,
  activeChannelId: null,
  openThreadId: null,
  targetId: null,
  focused: true,
  notice: null,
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
  | { type: "issue"; issue: Issue }
  | { type: "call"; call: Call }
  | { type: "inbox"; item: InboxItem }
  | { type: "mail"; threadId: string; messages: readonly MailMessage[] }
  | { type: "mail.opened"; threadId: string | null }
  | { type: "mail.read"; threadId: string }
  | { type: "company"; company: Company }
  | { type: "contact"; contact: Contact }
  | { type: "support.message"; message: SupportMessage }
  | { type: "code"; change: CodeChange }
  | { type: "resource"; resource: Resource }
  | { type: "resource.removed"; resourceId: string }
  | { type: "resource.typed"; resourceId: string; body: string }
  /** Time to save, or for something stuck: try again, over whatever it says now. */
  | { type: "resource.due"; resourceId: string }
  | { type: "resource.saving"; resourceId: string }
  | { type: "resource.saved"; resource: Resource; sent: string }
  | { type: "resource.retry"; resourceId: string }
  | { type: "resource.stuck"; resourceId: string; problem: string }
  | { type: "resource.discarded"; resourceId: string }
  | { type: "support"; conversationId: string; messages: readonly SupportMessage[] }
  | { type: "support.opened"; conversationId: string | null }
  | { type: "resource.opened"; resourceId: string | null }
  | { type: "channel.opened"; channelId: string | null }
  | { type: "channel.read"; channelId: string }
  | { type: "target"; messageId: string | null }
  | { type: "focus"; focused: boolean }
  | { type: "notice"; text: string | null }
  | { type: "thread.opened"; parentId: string }
  | { type: "thread.closed" }
  | { type: "send.queued"; pending: PendingMessage | PendingAnswer }
  | { type: "send.started"; clientId: string }
  /** Network trouble: back to the queue, sent again once online. */
  | { type: "send.requeued"; clientId: string }
  | { type: "send.failed"; clientId: string; error: string }
  | { type: "send.discarded"; clientId: string }
  | { type: "change.queued"; id: string; change: Change }
  | { type: "change.started"; id: string }
  | { type: "change.requeued"; id: string }
  /** The server answered: with the new version, or null if it refused. */
  | { type: "change.settled"; id: string; result: Confirmed | null };

/** The new version of whatever a change was made to. */
export type Confirmed = { message: Message } | { issue: Issue } | { resource: Resource } | { item: InboxItem } | { conversation: Conversation } | { alerts: readonly string[] };

export function present(state: State, p: Proposal): State {
  switch (p.type) {
    case "signed-out":
      return { ...initialState, status: "signed-out", focused: state.focused };

    case "status":
      return p.status === state.status ? state : { ...state, status: p.status };

    case "snapshot":
      return {
        ...mergeMessages(state, p.snapshot.inbox.messages),
        me: p.snapshot.me,
        seq: p.snapshot.seq,
        users: byId(p.snapshot.users),
        channels: byId(p.snapshot.channels),
        issues: byId(p.snapshot.issues),
        unread: p.snapshot.unread,
        alerts: p.snapshot.alerts,
        calls: p.snapshot.calls && byId(p.snapshot.calls),
        inbox: byId(p.snapshot.inbox.items),
        mailbox: p.snapshot.mailbox,
        code: byId(p.snapshot.code),
        repos: Object.fromEntries(p.snapshot.repos.map((r) => [r.name, r])),
        companies: byId(p.snapshot.companies),
        contacts: byId(p.snapshot.contacts),
        conversations: byId(p.snapshot.conversations),
        resources: byId(p.snapshot.resources),
        // Events may have been missed, so whatever is loaded could be out of date.
        staleMail: Object.keys(state.mail),
        mailRevision: state.mailRevision + 1,
      };

    case "event":
      // Duplicate or pre-snapshot. Holes are normal: other people's private events are skipped.
      if (state.seq === null || p.seq <= state.seq) return state;
      return { ...applyEvent(state, p.event), seq: p.seq };

    case "page": {
      const ids = p.page.messages.map((m) => m.id);
      const loaded = state.timelines[p.channelId];
      // After a long absence the newest page may not reach what's loaded. Drop the
      // old part instead of hiding the gap; scrolling back loads it again.
      const gap = !p.older && p.page.hasMore && loaded?.ids.length && ids[0]! > loaded.ids[loaded.ids.length - 1]!;
      const existing = gap ? undefined : loaded;
      return {
        ...mergeMessages(state, p.page.messages),
        timelines: {
          ...state.timelines,
          [p.channelId]: {
            ids: unionSorted(existing?.ids ?? [], ids),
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

    case "issue":
      return acceptIssue(state, p.issue);

    case "call":
      return applyEvent(state, { type: "call.changed", call: p.call });

    case "inbox":
      return acceptItem(state, p.item);

    case "mail":
      return {
        ...state,
        mail: { ...state.mail, [p.threadId]: p.messages },
        staleMail: state.staleMail.filter((id) => id !== p.threadId),
      };

    case "mail.opened":
      return p.threadId === state.openMailId ? state : { ...state, openMailId: p.threadId };

    case "mail.read": {
      const messages = state.mail[p.threadId];
      if (!messages) return state;
      return { ...state, mail: { ...state.mail, [p.threadId]: messages.map((m) => ({ ...m, seen: true })) } };
    }

    case "company":
      return applyEvent(state, { type: "company.saved", company: p.company });

    case "contact":
      return applyEvent(state, { type: "contact.saved", contact: p.contact });

    case "support":
      return {
        ...acceptSupport(state, p.messages),
        loadedConversations: [...new Set([...state.loadedConversations, p.conversationId])],
      };

    case "support.message":
      return acceptSupport(state, [p.message]);

    case "code":
      return applyEvent(state, { type: "code.saved", change: p.change });

    case "resource":
      return acceptResource(state, p.resource);

    case "resource.removed":
      return applyEvent(state, { type: "resource.removed", resourceId: p.resourceId });

    case "resource.typed": {
      const saved = state.resources[p.resourceId];
      const before = state.unsaved[p.resourceId];
      if (!saved || (before?.body ?? saved.body) === p.body) return state;
      const start: Unsaved = { body: p.body, basedOn: saved.version, state: "typing", problem: null };
      return withUnsaved(state, p.resourceId, before ? { ...before, body: p.body, state: before.state === "due" ? "typing" : before.state } : start);
    }

    case "resource.due": {
      const before = state.unsaved[p.resourceId];
      const saved = state.resources[p.resourceId];
      if (!before || !saved || before.state === "saving") return state;
      const basedOn = before.state === "stuck" ? saved.version : before.basedOn;
      return withUnsaved(state, p.resourceId, { ...before, basedOn, state: "due", problem: null });
    }

    case "resource.saving":
      return patchUnsaved(state, p.resourceId, { state: "saving" });

    case "resource.saved": {
      const next = acceptResource(state, p.resource);
      const more = next.unsaved[p.resource.id];
      return more && more.body !== p.sent
        ? withUnsaved(next, p.resource.id, { ...more, basedOn: p.resource.version, state: "typing" })
        : withUnsaved(next, p.resource.id, null);
    }

    case "resource.retry":
      return patchUnsaved(state, p.resourceId, { state: "typing" });

    case "resource.stuck":
      return patchUnsaved(state, p.resourceId, { state: "stuck", problem: p.problem });

    case "resource.discarded":
      return withUnsaved(state, p.resourceId, null);

    case "support.opened":
      return p.conversationId === state.openConversationId ? state : { ...state, openConversationId: p.conversationId };

    case "resource.opened":
      return p.resourceId === state.openResourceId ? state : { ...state, openResourceId: p.resourceId };

    case "channel.opened":
      if (p.channelId === state.activeChannelId) return state;
      return { ...state, activeChannelId: p.channelId, openThreadId: null, targetId: null };

    case "channel.read":
      return markRead(state, p.channelId);

    case "target":
      return { ...state, targetId: p.messageId };

    case "focus":
      return p.focused === state.focused ? state : { ...state, focused: p.focused };

    case "notice":
      return { ...state, notice: p.text };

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

    case "change.queued":
      return { ...state, changes: [...state.changes, { id: p.id, change: p.change, state: "queued" }] };

    case "change.started":
      return updateChange(state, p.id, "sending");

    case "change.requeued":
      return updateChange(state, p.id, "queued");

    case "change.settled": {
      const settled = { ...state, changes: state.changes.filter((c) => c.id !== p.id) };
      if (!p.result) return settled;
      if ("alerts" in p.result) return { ...settled, alerts: p.result.alerts };
      if ("resource" in p.result) return acceptResource(settled, p.result.resource);
      if ("message" in p.result) return acceptMessage(settled, p.result.message);
      if ("conversation" in p.result) return acceptConversation(settled, p.result.conversation);
      return "issue" in p.result ? acceptIssue(settled, p.result.issue) : acceptItem(settled, p.result.item);
    }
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
      return countUnread(acceptMessage(state, event.message), event.message);
    case "message.updated":
      return acceptMessage(state, event.message);
    case "channel.read":
      return markRead(state, event.channelId);
    case "alerts.changed":
      return { ...state, alerts: event.channelIds };
    case "call.changed": {
      const { call } = event;
      return { ...state, calls: { ...state.calls, [call.id]: newest(state.calls?.[call.id], call) } };
    }
    case "issue.created":
    case "issue.updated":
      return acceptIssue(state, event.issue);
    case "inbox.updated":
      return acceptItem(state, event.item);
    case "mail.changed":
      return {
        ...state,
        staleMail: [...new Set([...state.staleMail, ...event.threadIds.filter((id) => state.mail[id])])],
        mailRevision: state.mailRevision + 1,
      };
    case "company.saved": {
      const { company } = event;
      return { ...state, companies: { ...state.companies, [company.id]: newest(state.companies[company.id], company) } };
    }
    case "contact.saved": {
      const { contact } = event;
      return { ...state, contacts: { ...state.contacts, [contact.id]: newest(state.contacts[contact.id], contact) } };
    }
    case "conversation.saved":
      return acceptConversation(state, event.conversation);
    case "support.message":
      return acceptSupport(state, [event.message]);
    case "resource.saved":
      return acceptResource(state, event.resource);
    case "resource.removed": {
      const { [event.resourceId]: _, ...resources } = state.resources;
      return withUnsaved({ ...state, resources }, event.resourceId, null);
    }
    case "repo.saved": {
      const { repo } = event;
      return { ...state, repos: { ...state.repos, [repo.name]: newest(state.repos[repo.name], repo) } };
    }
    case "code.saved": {
      const { change } = event;
      return { ...state, code: { ...state.code, [change.id]: newest(state.code[change.id], change) } };
    }
  }
}

const newest = <T extends { version: number }>(known: T | undefined, incoming: T): T =>
  known && known.version >= incoming.version ? known : incoming;

/** Takes a message in from an event or a response; the newest version wins. */
function acceptMessage(state: State, m: Message): State {
  const outbox = m.clientId
    ? state.outbox.filter((p) => !(p.clientId === m.clientId && p.authorId === m.authorId))
    : state.outbox;
  const next = { ...state, outbox, messages: { ...state.messages, [m.id]: newest(state.messages[m.id], m) } };

  if (m.parentId) {
    const thread = state.threads[m.parentId];
    if (!thread || thread.includes(m.id)) return next;
    return { ...next, threads: { ...state.threads, [m.parentId]: insertSorted(thread, m.id) } };
  }
  const timeline = state.timelines[m.channelId];
  if (!timeline || timeline.ids.includes(m.id)) return next;
  // Older than what's loaded: showing it now would hide the gap before it. Paging back brings it in.
  if (timeline.hasMore && timeline.ids[0] && m.id < timeline.ids[0]) return next;
  return {
    ...next,
    timelines: { ...state.timelines, [m.channelId]: { ...timeline, ids: insertSorted(timeline.ids, m.id) } },
  };
}

const acceptIssue = (state: State, issue: Issue): State => ({
  ...state,
  issues: { ...state.issues, [issue.id]: newest(state.issues[issue.id], issue) },
});

const acceptResource = (state: State, r: Resource): State => ({
  ...state,
  resources: { ...state.resources, [r.id]: newest(state.resources[r.id], r) },
});

function withUnsaved(state: State, id: string, unsaved: Unsaved | null): State {
  const { [id]: _, ...others } = state.unsaved;
  return { ...state, unsaved: unsaved ? { ...others, [id]: unsaved } : others };
}

function patchUnsaved(state: State, id: string, patch: Partial<Unsaved>): State {
  const before = state.unsaved[id];
  return before ? withUnsaved(state, id, { ...before, ...patch }) : state;
}

const acceptItem = (state: State, item: InboxItem): State => ({
  ...state,
  inbox: { ...state.inbox, [item.id]: newest(state.inbox[item.id], item) },
});

const acceptConversation = (state: State, c: Conversation): State => ({
  ...state,
  conversations: { ...state.conversations, [c.id]: newest(state.conversations[c.id], c) },
});

function acceptSupport(state: State, incoming: readonly SupportMessage[]): State {
  const arrived = new Set(incoming.map((m) => m.clientId));
  return {
    ...state,
    supportMessages: { ...state.supportMessages, ...byId(incoming.map((m) => newest(state.supportMessages[m.id], m))) },
    outbox: state.outbox.filter((p) => !("conversationId" in p && arrived.has(p.clientId))),
  };
}

function countUnread(state: State, m: Message): State {
  if (!state.me || m.authorId === state.me.id) return state;
  const before = state.unread[m.channelId] ?? { count: 0, mentions: 0 };
  const after = {
    count: before.count + (m.parentId ? 0 : 1),
    mentions: before.mentions + (m.mentions.includes(state.me.id) ? 1 : 0),
  };
  return { ...state, unread: { ...state.unread, [m.channelId]: after } };
}

function markRead(state: State, channelId: string): State {
  if (!state.unread[channelId]) return state;
  const { [channelId]: _, ...unread } = state.unread;
  return { ...state, unread };
}

function mergeMessages(state: State, incoming: readonly Message[]): State {
  const messages = { ...state.messages }; // local copy; mutation stays inside this function
  for (const m of incoming) messages[m.id] = newest(messages[m.id], m);
  return { ...state, messages };
}

const updateChange = (state: State, id: string, to: PendingChange["state"]): State => ({
  ...state,
  changes: state.changes.map((c) => (c.id === id ? { ...c, state: to } : c)),
});

function updatePending(state: State, clientId: string, patch: Pick<Pending, "state" | "error">): State {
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

function applyToMessage(m: Message, change: Change, myId: string): Message {
  switch (change.kind) {
    case "edit-message":
      return { ...m, body: change.body, editedAt: m.editedAt ?? m.createdAt };
    case "delete-message":
      return { ...m, body: "", attachments: [], reactions: [], deletedAt: m.createdAt };
    case "react":
      return { ...m, reactions: withReaction(m.reactions, change.emoji, myId, change.on) };
    case "update-issue":
    case "update-conversation":
    case "discard-draft":
    case "update-inbox":
    case "set-alert":
    case "rename-resource":
      return m;
  }
}

function withReaction(reactions: Message["reactions"], emoji: string, userId: string, on: boolean) {
  const others = (ids: readonly string[]) => ids.filter((id) => id !== userId);
  if (on && !reactions.some((r) => r.emoji === emoji)) return [...reactions, { emoji, userIds: [userId] }];
  return reactions
    .map((r) => (r.emoji === emoji ? { emoji, userIds: on ? [...others(r.userIds), userId] : others(r.userIds) } : r))
    .filter((r) => r.userIds.length > 0);
}

/** A message with the user's unconfirmed changes on top. */
function viewMessage(s: State, id: string): Message {
  const mine = s.changes.filter((c) => "messageId" in c.change && c.change.messageId === id);
  return mine.reduce((m, c) => applyToMessage(m, c.change, s.me?.id ?? ""), s.messages[id]!);
}

function viewIssue(s: State, issue: Issue): Issue {
  return s.changes.reduce(
    (i, { change }) => (change.kind === "update-issue" && change.issueId === i.id ? { ...i, ...change.patch } : i),
    issue,
  );
}

function viewItem(s: State, item: InboxItem): InboxItem {
  return s.changes.reduce(
    (i, { change: c }) => (c.kind === "update-inbox" && c.itemId === i.id && c.at === i.at ? { ...i, state: c.state } : i),
    item,
  );
}

/** Whether a channel rings the user's phone, or null if theirs can't be rung. */
export const selectAlert = (s: State, channelId: string): boolean | null =>
  s.alerts &&
  s.changes.reduce((on, { change: c }) => (c.kind === "set-alert" && c.channelId === channelId ? c.on : on), s.alerts.includes(channelId));

export type TimelineItem = Message | PendingMessage;

export const isPending = (item: TimelineItem): item is PendingMessage => "state" in item;

/** The same before and after the server confirms a message, so its row is never rebuilt. */
export const itemKey = (item: TimelineItem): string => item.clientId ?? (item as Message).id;

/** Everyone on the team, agents included, by name. */
export const selectTeam = (s: State): readonly User[] =>
  Object.values(s.users)
    .filter((u) => !u.removed)
    .sort((a, b) => a.name.localeCompare(b.name));

/** Channels open to everyone, by name. */
export const selectChannels = (s: State): readonly Channel[] =>
  Object.values(s.channels)
    .filter((c) => !c.members)
    .sort((a, b) => a.name.localeCompare(b.name));

export const selectActiveChannel = (s: State): Channel | null =>
  (s.activeChannelId && s.channels[s.activeChannelId]) || null;

/** The direct conversation with someone, if one was ever started. */
export const selectDmWith = (s: State, userId: string): Channel | null =>
  Object.values(s.channels).find((c) => {
    if (!c.members || !s.me) return false;
    return userId === s.me.id
      ? c.members.length === 1
      : c.members.length === 2 && c.members.includes(userId);
  }) ?? null;

/** "#general", or the other person's name for a direct conversation. */
export function channelTitle(s: State, channel: Channel): string {
  if (!channel.members) return `#${channel.name}`;
  const other = channel.members.find((id) => id !== s.me?.id);
  return other ? (s.users[other]?.name ?? "Unknown") : `${s.me?.name} (you)`;
}

const openCalls = (s: State): readonly Call[] => Object.values(s.calls ?? {}).filter((c) => c.endedAt === null);

/** The call going on in a channel or direct conversation. */
export const selectCall = (s: State, channelId: string): Call | null => openCalls(s).find((c) => c.channelId === channelId) ?? null;

/** Whether someone could be talked to there: not alone, nor with an agent. */
export function selectCanCall(s: State, channel: Channel): boolean {
  if (!s.calls) return false;
  return !channel.members || channel.members.some((id) => id !== s.me?.id && s.users[id]?.agentOf === null);
}

/** Someone calling the user directly, whom they haven't answered on any device. */
export const selectRinging = (s: State): Call | null => {
  const myId = s.me?.id;
  if (!myId || s.status !== "online") return null; // it may have ended without us hearing of it
  return openCalls(s).find((c) => s.channels[c.channelId]?.members && c.startedBy !== myId && !c.joined.includes(myId)) ?? null;
};

const pendingMessages = (s: State): readonly PendingMessage[] => s.outbox.filter((p) => "channelId" in p);

/** A deleted message stays visible only while its thread still has replies. */
const isGone = (m: Message): boolean => m.deletedAt !== null && m.replyCount === 0;

/** Confirmed messages followed by this channel's pending sends. */
export function selectTimeline(s: State, channelId: string): readonly TimelineItem[] {
  const confirmed = (s.timelines[channelId]?.ids ?? []).map((id) => viewMessage(s, id)).filter((m) => !isGone(m));
  return [...confirmed, ...pendingMessages(s).filter((p) => p.channelId === channelId && p.parentId === null)];
}

export function selectThread(s: State, parentId: string): readonly TimelineItem[] {
  const confirmed = (s.threads[parentId] ?? []).map((id) => viewMessage(s, id)).filter((m) => !isGone(m));
  return [...confirmed, ...pendingMessages(s).filter((p) => p.parentId === parentId)];
}

export const selectOpenThreadParent = (s: State): Message | null =>
  s.openThreadId && s.messages[s.openThreadId] ? viewMessage(s, s.openThreadId) : null;

const PRIORITY_ORDER = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 } as const;

/** Most urgent first, then newest. */
export const selectIssues = (s: State): readonly Issue[] =>
  Object.values(s.issues)
    .map((i) => viewIssue(s, i))
    .sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.number - a.number);

export const selectIssue = (s: State, number: number): Issue | null => {
  const issue = Object.values(s.issues).find((i) => i.number === number);
  return issue ? viewIssue(s, issue) : null;
};

/** The code for an issue, latest first. */
export const selectCode = (s: State, number: number): readonly CodeChange[] =>
  Object.values(s.code)
    .filter((c) => c.issues.includes(number))
    .sort((a, b) => b.at - a.at);

export const selectRepos = (s: State): readonly CodeRepo[] => Object.values(s.repos).sort((a, b) => a.name.localeCompare(b.name));

/** A repository's open branches, the oldest first: those need landing most. */
export const selectOpenBranches = (s: State, repo: string): readonly CodeChange[] =>
  Object.values(s.code)
    .filter((c) => c.repo === repo && c.state === "open")
    .sort((a, b) => a.since - b.since);

/** What landed but isn't running yet, in repositories that say what is. */
export const selectNotLive = (s: State, repo: string): readonly CodeChange[] =>
  s.repos[repo]?.live
    ? Object.values(s.code)
        .filter((c) => c.repo === repo && c.state === "landed" && !c.isLive)
        .sort((a, b) => a.at - b.at)
    : [];

export const selectIsMainBroken = (s: State): boolean => Object.values(s.repos).some((r) => r.checks === "failed");

/** Everything not done yet, latest activity first. */
export const selectInbox = (s: State): readonly InboxItem[] =>
  Object.values(s.inbox)
    .map((i) => viewItem(s, i))
    .filter((i) => i.state !== "done")
    .sort((a, b) => b.at - a.at);

export const selectInboxUnread = (s: State): number => selectInbox(s).filter((i) => i.state === "unread").length;

/** Whether the user is looking at what an inbox item is about. */
function isOnScreen(s: State, item: InboxItem): boolean {
  if (!s.focused) return false;
  if (!("channelId" in item)) {
    if (item.cause.kind === "support") {
      const id = item.cause.conversationId;
      return s.openConversationId === id && s.loadedConversations.includes(id);
    }
    if (item.cause.kind === "resource") return s.openResourceId === item.cause.resourceId;
    if (item.cause.kind === "checks" || item.cause.kind === "main") return false; // seeing the issue isn't seeing what failed
    const id = item.cause.mailThreadId;
    return s.openMailId === id && s.mail[id] !== undefined && !s.staleMail.includes(id);
  }
  const { channelId, threadId } = item;
  if (s.activeChannelId !== channelId || !s.timelines[channelId]) return false;
  return threadId === null || (s.openThreadId === threadId && s.threads[threadId] !== undefined);
}

/** The inbox item for an email conversation, while it isn't done. */
export const selectMailItem = (s: State, threadId: string): InboxItem | null =>
  selectInbox(s).find((i) => i.cause.kind === "email" && i.cause.mailThreadId === threadId) ?? null;

/** Support requests, latest activity first. */
export const selectConversations = (s: State): readonly Conversation[] =>
  Object.values(s.conversations)
    .map((c) => viewConversation(s, c))
    .sort((a, b) => b.at - a.at);

export const selectConversation = (s: State, id: string): Conversation | null =>
  s.conversations[id] ? viewConversation(s, s.conversations[id]) : null;

/** How many customers are waiting for an answer. */
export const selectWaiting = (s: State): number =>
  selectConversations(s).filter((c) => c.waiting && c.status === "open").length;

function viewConversation(s: State, conversation: Conversation): Conversation {
  const sending = s.outbox.some((p) => "conversationId" in p && p.conversationId === conversation.id && p.fromDraft && p.state !== "failed");
  return s.changes.reduce(
    (c, { change }) => {
      if (!("conversationId" in change) || change.conversationId !== c.id) return c;
      return change.kind === "discard-draft" ? { ...c, draft: null } : { ...c, status: change.status };
    },
    sending ? { ...conversation, draft: null } : conversation,
  );
}

/** A support conversation followed by what hasn't been sent yet. */
export const selectSupportMessages = (s: State, id: string): readonly (SupportMessage | PendingAnswer)[] => [
  ...Object.values(s.supportMessages)
    .filter((m) => m.conversationId === id)
    .sort((a, b) => (a.id < b.id ? -1 : 1)),
  ...s.outbox.filter((p) => "conversationId" in p).filter((p) => p.conversationId === id),
];

/** What a customer or resource named in text is called. */
export const selectRefName = (s: State, ref: Ref): string | null =>
  refName(ref, { company: (id) => s.companies[id], contact: (id) => s.contacts[id], conversation: (id) => s.conversations[id], resource: (id) => s.resources[id] });

/** "Jo, Acme" */
export function contactTitle(s: State, contactId: string): string {
  const contact = s.contacts[contactId];
  if (!contact) return "Unknown";
  return [contact.name, s.companies[contact.companyId]?.name].filter(Boolean).join(", ");
}

/** A resource with what the user has changed. */
function viewResource(s: State, resource: Resource): Resource {
  const body = s.unsaved[resource.id]?.body ?? resource.body;
  return s.changes.reduce((r, { change: c }) => (c.kind === "rename-resource" && c.resourceId === r.id ? { ...r, title: c.title } : r), { ...resource, body });
}

/** The last changed first. */
export const selectResources = (s: State): readonly Resource[] =>
  Object.values(s.resources)
    .map((r) => viewResource(s, r))
    .sort((a, b) => b.updatedAt - a.updatedAt);

export const selectResource = (s: State, id: string): Resource | null => (s.resources[id] ? viewResource(s, s.resources[id]) : null);

// --- Next actions ---

export type Effect =
  | { kind: "load-latest"; channelId: string }
  | { kind: "load-thread"; channelId: string; parentId: string }
  | { kind: "mark-read"; channelId: string }
  | { kind: "read-item"; itemId: string; at: number }
  | { kind: "load-mail"; threadId: string }
  | { kind: "read-mail"; threadId: string }
  | { kind: "load-support"; conversationId: string }
  | { kind: "save-resource"; resourceId: string }
  | { kind: "send"; clientId: string }
  | { kind: "change"; id: string };

export function effectKey(e: Effect): string {
  switch (e.kind) {
    case "load-latest":
    case "mark-read":
      return `${e.kind}:${e.channelId}`;
    case "load-thread":
      return `${e.kind}:${e.parentId}`;
    case "read-item":
      return `${e.kind}:${e.itemId}:${e.at}`;
    case "load-mail":
    case "read-mail":
      return `${e.kind}:${e.threadId}`;
    case "load-support":
      return `${e.kind}:${e.conversationId}`;
    case "save-resource":
      return `${e.kind}:${e.resourceId}`;
    case "send":
      return `${e.kind}:${e.clientId}`;
    case "change":
      return `${e.kind}:${e.id}`;
  }
}

/** What the shell should do next, given this state. Network effects wait until online. */
export function nextActions(s: State): readonly Effect[] {
  if (s.status !== "online") return [];
  const effects: Effect[] = [];
  const active = s.activeChannelId;
  if (active && !s.timelines[active]) effects.push({ kind: "load-latest", channelId: active });
  if (active && s.focused && s.timelines[active] && s.unread[active]) {
    effects.push({ kind: "mark-read", channelId: active });
  }
  const parent = selectOpenThreadParent(s);
  if (parent && !s.threads[parent.id]) {
    effects.push({ kind: "load-thread", channelId: parent.channelId, parentId: parent.id });
  }
  for (const item of selectInbox(s)) {
    if (item.state === "unread" && isOnScreen(s, item)) effects.push({ kind: "read-item", itemId: item.id, at: item.at });
  }
  const mailId = s.openMailId;
  if (mailId) {
    const mail = s.mail[mailId];
    if (!mail || s.staleMail.includes(mailId)) effects.push({ kind: "load-mail", threadId: mailId });
    else if (s.focused && mail.some((m) => !m.seen && !m.outgoing)) effects.push({ kind: "read-mail", threadId: mailId });
  }
  const conversationId = s.openConversationId;
  if (conversationId && s.conversations[conversationId] && !s.loadedConversations.includes(conversationId)) {
    effects.push({ kind: "load-support", conversationId });
  }
  for (const [resourceId, { state }] of Object.entries(s.unsaved)) if (state === "due") effects.push({ kind: "save-resource", resourceId });
  // One at a time, oldest first, so things reach the server in the order the user did them.
  const nextSend = s.outbox.find((p) => p.state === "queued");
  if (nextSend && !s.outbox.some((p) => p.state === "sending")) {
    effects.push({ kind: "send", clientId: nextSend.clientId });
  }
  const nextChange = s.changes[0];
  if (nextChange?.state === "queued") effects.push({ kind: "change", id: nextChange.id });
  return effects;
}
