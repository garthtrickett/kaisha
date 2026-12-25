import type { Call, InboxItem, Issue, MailMessage, Message, Snapshot, TeamInboxItem } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import {
  initialState,
  nextActions,
  present,
  selectInbox,
  selectInboxUnread,
  selectCall,
  selectCanCall,
  selectIssue,
  selectRinging,
  selectThread,
  selectTimeline,
  type Change,
  type PendingMessage,
  type Proposal,
  type State,
} from "../src/model";

const me = { id: "me", name: "me", createdAt: 0, agentOf: null, removed: false };
const other = { id: "other", name: "other", createdAt: 0, agentOf: null, removed: false };
const snapshot: Snapshot = {
  me,
  users: [me, other],
  channels: [
    { id: "c1", name: "general", members: null, createdAt: 0 },
    { id: "c2", name: "random", members: null, createdAt: 0 },
  ],
  issues: [],
  unread: {},
  inbox: { items: [], messages: [] },
  mailbox: null, companies: [], contacts: [], conversations: [], resources: [], code: [], repos: [], alerts: null, calls: null,
  seq: 10,
};

const msg = (id: string, over: Partial<Message> = {}): Message => ({
  id,
  channelId: "c1",
  authorId: other.id,
  body: id,
  parentId: null,
  clientId: null,
  replyCount: 0,
  version: 1,
  mentions: [],
  reactions: [],
  attachments: [],
  createdAt: 0,
  editedAt: null,
  deletedAt: null,
  ...over,
});

const pending = (clientId: string, over: Partial<PendingMessage> = {}): PendingMessage => ({
  clientId,
  channelId: "c1",
  parentId: null,
  authorId: me.id,
  body: clientId,
  attachments: [],
  createdAt: 0,
  state: "queued",
  error: null,
  ...over,
});

const run = (...proposals: Proposal[]): State => proposals.reduce(present, initialState);

const ready: Proposal[] = [
  { type: "snapshot", snapshot },
  { type: "status", status: "online" },
  { type: "channel.opened", channelId: "c1" },
  { type: "page", channelId: "c1", page: { messages: [msg("a1")], hasMore: true }, older: false },
];

const created = (seq: number, m: Message): Proposal => ({
  type: "event",
  seq,
  event: { type: "message.created", message: m },
});

describe("present", () => {
  it("never mutates the previous state", () => {
    const before = run(...ready);
    const frozen = JSON.stringify(before);
    present(before, created(11, msg("a2")));
    present(before, { type: "send.queued", pending: pending("p1") });
    expect(JSON.stringify(before)).toBe(frozen);
  });

  it("applies events in order and ignores duplicates", () => {
    const s = run(...ready, created(11, msg("a2")), created(11, msg("a2")));
    expect(s.seq).toBe(11);
    expect(selectTimeline(s, "c1").map((m) => ("id" in m ? m.id : ""))).toEqual(["a1", "a2"]);
  });

  it("skips over holes left by other people's private events", () => {
    const s = run(...ready, created(13, msg("a2")));
    expect(s.seq).toBe(13);
    expect(s.timelines.c1!.ids).toEqual(["a1", "a2"]);
  });

  it("replaces a pending message with the confirmed one, once", () => {
    const confirmed = msg("a2", { authorId: me.id, clientId: "p1" });
    const s = run(
      ...ready,
      { type: "send.queued", pending: pending("p1") },
      { type: "message", message: confirmed },
      created(11, confirmed),
    );
    expect(s.outbox).toEqual([]);
    expect(selectTimeline(s, "c1")).toEqual([msg("a1"), confirmed]);
  });

  it("shows pending sends after confirmed messages, in the right thread", () => {
    const s = run(
      ...ready,
      { type: "send.queued", pending: pending("p1") },
      { type: "send.queued", pending: pending("p2", { parentId: "a1" }) },
    );
    expect(selectTimeline(s, "c1").map((m) => m.body)).toEqual(["a1", "p1"]);
    expect(selectThread(s, "a1").map((m) => m.body)).toEqual(["p2"]);
  });

  it("keeps the newest version, whatever order versions arrive in", () => {
    const v3 = msg("a1", { version: 3, replyCount: 2 });
    const s = run(
      ...ready,
      { type: "event", seq: 11, event: { type: "message.updated", message: v3 } },
      { type: "page", channelId: "c1", page: { messages: [msg("a1", { version: 2 })], hasMore: true }, older: false },
    );
    expect(s.messages.a1).toEqual(v3);
  });

  it("doesn't show an updated message from beyond the loaded history", () => {
    const s = run(...ready, {
      type: "event",
      seq: 11,
      event: { type: "message.updated", message: msg("a0", { version: 2 }) },
    });
    expect(s.timelines.c1!.ids).toEqual(["a1"]);
  });

  it("drops old history rather than hide a gap after a long absence", () => {
    const page = (first: string, hasMore: boolean): Proposal => ({
      type: "page",
      channelId: "c1",
      page: { messages: [msg(first)], hasMore },
      older: false,
    });
    expect(run(...ready, page("a9", true)).timelines.c1).toEqual({ ids: ["a9"], hasMore: true });
    expect(run(...ready, page("a9", false)).timelines.c1!.ids).toEqual(["a1", "a9"]);
  });

  it("only lets older pages change hasMore", () => {
    const latest = run(...ready, {
      type: "page",
      channelId: "c1",
      page: { messages: [msg("a1")], hasMore: false },
      older: false,
    });
    expect(latest.timelines.c1!.hasMore).toBe(true);
    const older = present(latest, {
      type: "page",
      channelId: "c1",
      page: { messages: [msg("a0")], hasMore: false },
      older: true,
    });
    expect(older.timelines.c1).toEqual({ ids: ["a0", "a1"], hasMore: false });
  });

  it("counts unread messages and mentions from others, until read", () => {
    const s = run(
      ...ready,
      created(11, msg("b1", { channelId: "c2" })),
      created(12, msg("b2", { channelId: "c2", mentions: ["me"] })),
      created(13, msg("b3", { channelId: "c2", authorId: me.id })),
      created(14, msg("b4", { channelId: "c2", parentId: "b1" })),
    );
    expect(s.unread).toEqual({ c2: { count: 2, mentions: 1 } });
    const read = present(s, { type: "event", seq: 15, event: { type: "channel.read", channelId: "c2" } });
    expect(read.unread).toEqual({});
  });

  it("closes the thread when switching channels", () => {
    const s = run(...ready, { type: "thread.opened", parentId: "a1" });
    expect(present(s, { type: "channel.opened", channelId: "c2" }).openThreadId).toBeNull();
  });

  it("moves a pending send through its states", () => {
    const s1 = run(...ready, { type: "send.queued", pending: pending("p1") });
    const s2 = present(s1, { type: "send.started", clientId: "p1" });
    expect(s2.outbox[0]!.state).toBe("sending");
    const s3 = present(s2, { type: "send.failed", clientId: "p1", error: "nope" });
    expect(s3.outbox[0]).toMatchObject({ state: "failed", error: "nope" });
    expect(present(s3, { type: "send.discarded", clientId: "p1" }).outbox).toEqual([]);
  });
});

describe("inbox", () => {
  const item = (over: Partial<TeamInboxItem> = {}): TeamInboxItem => ({
    id: "i1",
    version: 1,
    state: "unread",
    at: 100,
    actorId: other.id,
    channelId: "c2",
    threadId: null,
    cause: { kind: "message", reason: "mention", messageId: "b1" },
    ...over,
  });
  const got = (seq: number, i: InboxItem): Proposal => ({ type: "event", seq, event: { type: "inbox.updated", item: i } });
  const mark = (id: string, state: InboxItem["state"], at = 100): Proposal => ({
    type: "change.queued",
    id,
    change: { kind: "update-inbox", itemId: "i1", at, state },
  });
  const reads = (s: State) => nextActions(s).filter((e) => e.kind === "read-item");
  const c2Page: Proposal = { type: "page", channelId: "c2", page: { messages: [], hasMore: false }, older: false };

  it("starts from the snapshot, with the messages it refers to", () => {
    const s = run({ type: "snapshot", snapshot: { ...snapshot, inbox: { items: [item()], messages: [msg("b1")] } } });
    expect(selectInbox(s)).toEqual([item()]);
    expect(s.messages.b1).toEqual(msg("b1"));
  });

  it("lists the latest activity first and counts what's unread", () => {
    const s = run(...ready, got(11, item({ id: "i2", at: 200, state: "read" })), got(12, item()), got(13, item({ id: "i3", at: 300 })));
    expect(selectInbox(s).map((i) => i.id)).toEqual(["i3", "i2", "i1"]);
    expect(selectInboxUnread(s)).toBe(2);
  });

  it("hides a done item at once, and undoing brings it back", () => {
    const done = run(...ready, got(11, item()), mark("x1", "done"));
    expect(selectInbox(done)).toEqual([]);
    expect(selectInbox(present(done, mark("x2", "read")))).toMatchObject([{ state: "read" }]);
  });

  it("shows newer activity even while a done is unconfirmed", () => {
    const s = run(...ready, got(11, item()), mark("x1", "done"), got(12, item({ version: 2, at: 101 })));
    expect(selectInbox(s)).toMatchObject([{ state: "unread", at: 101 }]);
  });

  it("reads an item when what it's about is on screen", () => {
    const s = run(...ready, got(11, item()));
    expect(reads(s)).toEqual([]);
    const opened = [{ type: "channel.opened", channelId: "c2" }, c2Page] satisfies Proposal[];
    const looking = opened.reduce(present, s);
    expect(reads(looking)).toEqual([{ kind: "read-item", itemId: "i1", at: 100 }]);
    expect(reads(present(looking, { type: "focus", focused: false }))).toEqual([]);
  });

  it("reads an item about a resource when that's opened", () => {
    const named: InboxItem = { id: "i2", version: 1, state: "unread", at: 7, actorId: "bob", cause: { kind: "resource", resourceId: "d1" } };
    const s = run({ type: "snapshot", snapshot }, { type: "status", status: "online" }, { type: "focus", focused: true }, got(11, named));
    expect(reads(s)).toEqual([]);
    expect(reads(present(s, { type: "resource.opened", resourceId: "d1" }))).toEqual([{ kind: "read-item", itemId: "i2", at: 7 }]);
  });

  it("reads a thread item only once its thread is open", () => {
    const s = run(...ready, got(11, item({ channelId: "c1", threadId: "a1" })));
    expect(reads(s)).toEqual([]);
    const open = [{ type: "thread.opened", parentId: "a1" }, { type: "thread", parentId: "a1", messages: [] }] satisfies Proposal[];
    expect(reads(open.reduce(present, s))).toHaveLength(1);
  });
});

describe("email", () => {
  const mail = (over: Partial<MailMessage> = {}): MailMessage => ({
    id: "m1",
    from: { name: "Jo", address: "jo@x.test" },
    to: [],
    cc: [],
    replyTo: [],
    subject: "Hi",
    at: 1,
    text: "Hello",
    html: null,
    attachments: [],
    outgoing: false,
    seen: false,
    ...over,
  });
  const cause = { kind: "email" as const, mailThreadId: "t1", from: "Jo", subject: "Hi", preview: "Hello" };
  const emailItem: InboxItem = { id: "i9", version: 1, state: "unread", at: 5, cause };
  const effects = (s: State) => nextActions(s).filter((e) => /mail|item/.test(e.kind));
  const opened: Proposal[] = [
    ...ready,
    { type: "event", seq: 11, event: { type: "inbox.updated", item: emailItem } },
    { type: "mail.opened", threadId: "t1" },
  ];

  it("loads an opened email, then reads it and its inbox item", () => {
    const s = run(...opened);
    expect(effects(s)).toEqual([{ kind: "load-mail", threadId: "t1" }]);
    const loaded = present(s, { type: "mail", threadId: "t1", messages: [mail()] });
    expect(effects(loaded)).toEqual([
      { kind: "read-item", itemId: "i9", at: 5 },
      { kind: "read-mail", threadId: "t1" },
    ]);
    expect(effects(present(loaded, { type: "mail.read", threadId: "t1" }))).toHaveLength(1);
  });

  it("doesn't count an email as read in the background", () => {
    const s = run(...opened, { type: "mail", threadId: "t1", messages: [mail()] }, { type: "focus", focused: false });
    expect(effects(s)).toEqual([]);
  });

  it("reloads an open email when it changes", () => {
    const loaded = run(...opened, { type: "mail", threadId: "t1", messages: [mail({ seen: true })] });
    const changed = present(loaded, { type: "event", seq: 12, event: { type: "mail.changed", threadIds: ["t1", "t2"] } });
    expect(changed.staleMail).toEqual(["t1"]);
    expect(changed.mailRevision).toBe(loaded.mailRevision + 1);
    expect(effects(changed)).toEqual([{ kind: "load-mail", threadId: "t1" }]);
  });
});

describe("unconfirmed changes", () => {
  const queue = (id: string, change: Change): Proposal => ({ type: "change.queued", id, change });
  const first = (s: State) => selectTimeline(s, "c1")[0] as Message | undefined;

  it("shows edits, reactions and deletes at once, and undoes refused ones", () => {
    const s = run(
      ...ready,
      queue("1", { kind: "edit-message", messageId: "a1", body: "new" }),
      queue("2", { kind: "react", messageId: "a1", emoji: "👍", on: true }),
    );
    expect(first(s)).toMatchObject({ body: "new", reactions: [{ emoji: "👍", userIds: ["me"] }] });
    const refused = present(s, { type: "change.settled", id: "1", result: null });
    expect(first(refused)).toMatchObject({ body: "a1", reactions: [{ emoji: "👍", userIds: ["me"] }] });
    expect(first(present(s, queue("3", { kind: "delete-message", messageId: "a1" })))).toBeUndefined();
  });

  it("removes only my own reaction", () => {
    const shared = msg("a1", { version: 2, reactions: [{ emoji: "👍", userIds: ["other", "me"] }] });
    const s = run(...ready, { type: "message", message: shared }, queue("1", { kind: "react", messageId: "a1", emoji: "👍", on: false }));
    expect(first(s)!.reactions).toEqual([{ emoji: "👍", userIds: ["other"] }]);
  });

  it("moves an issue at once and keeps the server's version afterwards", () => {
    const base: Issue = {
      id: "i1", version: 1, number: 1, title: "T", description: "", status: "todo", priority: "none",
      assigneeId: null, labels: [], creatorId: "me", channelId: "ci", source: null, createdAt: 0, updatedAt: 0,
    };
    const s = run(...ready, { type: "issue", issue: base }, queue("1", { kind: "update-issue", issueId: "i1", patch: { status: "done" } }));
    expect(selectIssue(s, 1)!.status).toBe("done");
    const settled = present(s, { type: "change.settled", id: "1", result: { issue: { ...base, version: 2, status: "done" } } });
    expect(settled.changes).toEqual([]);
    expect(selectIssue(settled, 1)!.status).toBe("done");
  });

  it("keeps a deleted message in place while its thread has replies", () => {
    const s = run(...ready, { type: "message", message: msg("a1", { version: 2, deletedAt: 1, replyCount: 1 }) });
    expect(first(s)).toMatchObject({ deletedAt: 1 });
  });
});

describe("nextActions", () => {
  it("marks the open channel read only while the user is looking", () => {
    const s = run(...ready, created(11, msg("a2")));
    expect(nextActions(s)).toContainEqual({ kind: "mark-read", channelId: "c1" });
    expect(nextActions(present(s, { type: "focus", focused: false }))).toEqual([]);
  });

  it("does nothing until online", () => {
    const s = run({ type: "snapshot", snapshot }, { type: "channel.opened", channelId: "c1" });
    expect(nextActions(s)).toEqual([]);
  });

  it("loads the active channel and open thread, and sends queued messages", () => {
    const s = run(
      { type: "snapshot", snapshot },
      { type: "status", status: "online" },
      { type: "channel.opened", channelId: "c2" },
      { type: "page", channelId: "c1", page: { messages: [msg("a1")], hasMore: false }, older: false },
      { type: "thread.opened", parentId: "a1" },
      { type: "send.queued", pending: pending("p1") },
      { type: "send.queued", pending: pending("p2", { state: "failed" }) },
    );
    expect(nextActions(s)).toEqual([
      { kind: "load-latest", channelId: "c2" },
      { kind: "load-thread", channelId: "c1", parentId: "a1" },
      { kind: "send", clientId: "p1" },
    ]);
  });
});

describe("calls", () => {
  const dm = { id: "d1", name: "dm", members: [me.id, other.id], createdAt: 0 };
  const bot = { ...other, id: "bot", agentOf: me.id };
  const call: Call = { id: "k1", version: 1, channelId: "d1", startedBy: other.id, startedAt: 0, present: [other.id], joined: [other.id], endedAt: null };
  const base: Proposal[] = [
    { type: "snapshot", snapshot: { ...snapshot, users: [me, other, bot], channels: [...snapshot.channels, dm], calls: [] } },
    { type: "status", status: "online" },
  ];
  const changed = (over: Partial<Call> = {}): Proposal => ({ type: "call", call: { ...call, ...over } });

  it("ring until they're answered, turned down or over", () => {
    expect(selectRinging(run(...base, changed()))?.id).toBe("k1");
    expect(selectRinging(run(...base, changed(), changed({ version: 2, joined: [other.id, me.id] })))).toBeNull();
    expect(selectRinging(run(...base, changed(), changed({ version: 2, endedAt: 1 })))).toBeNull();
    expect(selectRinging(run(...base, changed(), { type: "status", status: "offline" }))).toBeNull();
    expect(selectRinging(run(...base, changed({ startedBy: me.id })))).toBeNull();
    expect(selectRinging(run(...base, changed({ channelId: "c1" })))).toBeNull(); // channels don't ring
  });

  it("don't come back when an older version arrives late", () => {
    expect(selectCall(run(...base, changed({ version: 3, endedAt: 1 }), changed({ version: 1 })), "d1")).toBeNull();
  });

  it("are for people, where this server has them", () => {
    const s = run(...base);
    expect(selectCanCall(s, dm)).toBe(true);
    expect(selectCanCall(s, snapshot.channels[0]!)).toBe(true);
    expect(selectCanCall(s, { ...dm, members: [me.id, bot.id] })).toBe(false);
    expect(selectCanCall(s, { ...dm, members: [me.id] })).toBe(false);
    expect(selectCanCall(run({ type: "snapshot", snapshot }), dm)).toBe(false);
  });
});
