import type { Message, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import {
  initialState,
  nextActions,
  present,
  selectThread,
  selectTimeline,
  type PendingMessage,
  type Proposal,
  type State,
} from "../src/model";

const me = { id: "me", name: "me", createdAt: 0 };
const other = { id: "other", name: "other", createdAt: 0 };
const snapshot: Snapshot = {
  me,
  users: [me, other],
  channels: [
    { id: "c1", name: "general", createdAt: 0 },
    { id: "c2", name: "random", createdAt: 0 },
  ],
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
  createdAt: 0,
  editedAt: null,
  ...over,
});

const pending = (clientId: string, over: Partial<PendingMessage> = {}): PendingMessage => ({
  clientId,
  channelId: "c1",
  parentId: null,
  authorId: me.id,
  body: clientId,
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

  it("flags a gap instead of applying an out-of-order event", () => {
    const s = run(...ready, created(13, msg("a2")));
    expect(s.seq).toBe(10);
    expect(s.needsCatchUp).toBe(true);
    expect(nextActions(s)).toContainEqual({ kind: "catch-up" });
    expect(present(s, { type: "status", status: "connecting" }).needsCatchUp).toBe(false);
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

  it("counts a reply once, whether it arrives by response, event or both", () => {
    const reply = msg("r1", { parentId: "a1", authorId: me.id, clientId: "p1" });
    const s = run(...ready, { type: "message", message: reply }, created(11, reply));
    expect(s.messages.a1!.replyCount).toBe(1);
  });

  it("keeps the higher reply count when a stale page arrives", () => {
    const s = run(
      ...ready,
      created(11, msg("r1", { parentId: "a1" })),
      { type: "page", channelId: "c1", page: { messages: [msg("a1")], hasMore: true }, older: false },
    );
    expect(s.messages.a1!.replyCount).toBe(1);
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

  it("counts unread messages from others outside the active channel", () => {
    const s = run(
      ...ready,
      created(11, msg("b1", { channelId: "c2" })),
      created(12, msg("a2")),
      created(13, msg("b2", { channelId: "c2", authorId: me.id })),
    );
    expect(s.unread).toEqual({ c1: 0, c2: 1 });
    expect(present(s, { type: "channel.opened", channelId: "c2" }).unread.c2).toBe(0);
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

describe("nextActions", () => {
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
