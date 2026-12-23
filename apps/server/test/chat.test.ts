import type { Message } from "@kaisha/protocol";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { changeProblem, clampLimit, ftsQuery, notificationFor, notifyTargets, replyProblem, toPage } from "../src/chat/rules";
import { mediaWork, type MediaTools } from "../src/files";
import { cleanTranscript, conversionFor, isWorthTranscribing, type Probe } from "../src/files/rules";
import { noTools, setup } from "./helpers";

const msg = (over: Partial<Message> = {}): Message => ({
  id: "m",
  version: 1,
  channelId: "c1",
  authorId: "u",
  body: "",
  parentId: null,
  clientId: null,
  replyCount: 0,
  mentions: [],
  reactions: [],
  attachments: [],
  createdAt: 0,
  editedAt: null,
  deletedAt: null,
  ...over,
});

describe("chat rules", () => {
  it("only allows replies to top-level messages in the same channel", () => {
    expect(replyProblem(msg(), "c1")).toBeNull();
    expect(replyProblem(null, "c1")).toMatch(/not in this channel/);
    expect(replyProblem(msg({ channelId: "c2" }), "c1")).toMatch(/not in this channel/);
    expect(replyProblem(msg({ parentId: "p" }), "c1")).toMatch(/cannot have replies/);
  });

  it("pages newest-first rows into oldest-first order", () => {
    const rows = ["5", "4", "3"].map((id) => msg({ id }));
    expect(toPage(rows, 2)).toEqual({ messages: [rows[1], rows[0]], hasMore: true });
    expect(toPage(rows, 3).hasMore).toBe(false);
  });

  it("clamps page limits", () => {
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit("0")).toBe(50);
    expect(clampLimit("-5")).toBe(1);
    expect(clampLimit("1000")).toBe(100);
  });
});

describe("media rules", () => {
  const probe = (streams: Probe["streams"], duration = 5): Probe => ({ streams, format: { duration } });
  const args = (streams: Probe["streams"]) => {
    const c = conversionFor(probe(streams));
    return typeof c === "string" ? c : c.args.join(" ");
  };

  it("only re-encodes what browsers can't play", () => {
    expect(args([{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" }])).toContain("-c:v copy");
    expect(args([{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p10le" }])).toContain("-c:v libx264");
    expect(args([{ codec_type: "audio", codec_name: "mp3" }])).toBe("plays as is");
    expect(args([{ codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } }, { codec_type: "audio", codec_name: "mp3" }])).toBe("plays as is");
    expect(args([])).toBe("unplayable");
  });

  it("writes out what's said, unless that takes hours", () => {
    expect(isWorthTranscribing(probe([{ codec_type: "audio" }]))).toBe(true);
    expect(isWorthTranscribing(probe([{ codec_type: "audio" }], 3600))).toBe(false);
    expect(isWorthTranscribing(probe([{ codec_type: "video" }]))).toBe(false);
    expect(cleanTranscript(" Hello\n there. (music)\n")).toBe("Hello there.");
    expect(cleanTranscript(" [BLANK_AUDIO]\n")).toBeNull();
  });
});

describe("channels", () => {
  it("creates channels with normalized names and rejects duplicates", async () => {
    const { login, call, frames } = setup();
    const a = await login();
    const res = await call(a, "/api/channels", { name: "  Eng-Team " });
    expect(res.status).toBe(201);
    expect((await res.json()).channel.name).toBe("eng-team");
    expect(frames.at(-1)).toMatchObject({ type: "event", event: { type: "channel.created" } });
    expect((await call(a, "/api/channels", { name: "eng-team" })).status).toBe(409);
    expect((await call(a, "/api/channels", { name: "no spaces" })).status).toBe(400);
  });
});

describe("messages", () => {
  it("posts, records an event and lists messages", async () => {
    const { login, general, send, call, frames } = setup();
    const a = await login();
    const ch = await general(a);
    const res = await send(a, ch, " hello ");
    expect(res.status).toBe(201);
    const { message } = await res.json();
    expect(message.body).toBe("hello");
    expect(frames.at(-1)).toMatchObject({ type: "event", event: { type: "message.created", message } });
    const page = await (await call(a, `/api/channels/${ch}/messages`)).json();
    expect(page.messages.map((m: Message) => m.body)).toEqual(["hello"]);
  });

  it("treats a repeated clientId as the same send", async () => {
    const { login, general, call, frames } = setup();
    const a = await login();
    const ch = await general(a);
    const body = { body: "once", clientId: "same" };
    const first = await call(a, `/api/channels/${ch}/messages`, body);
    const retry = await call(a, `/api/channels/${ch}/messages`, body);
    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect((await retry.json()).message.id).toBe((await first.json()).message.id);
    expect(frames.filter((f) => f.type === "event" && f.event.type === "message.created")).toHaveLength(1);
  });

  it("rejects empty bodies, missing clientIds and unknown channels", async () => {
    const { login, general, send, call } = setup();
    const a = await login();
    const ch = await general(a);
    expect((await send(a, ch, "   ")).status).toBe(400);
    expect((await call(a, `/api/channels/${ch}/messages`, { body: "x" })).status).toBe(400);
    expect((await send(a, "nope", "x")).status).toBe(404);
  });

  it("pages with a before cursor", async () => {
    const { login, general, send, call } = setup();
    const a = await login();
    const ch = await general(a);
    for (let i = 0; i < 5; i++) await send(a, ch, `m${i}`);
    const p1 = await (await call(a, `/api/channels/${ch}/messages?limit=2`)).json();
    expect(p1.messages.map((m: Message) => m.body)).toEqual(["m3", "m4"]);
    expect(p1.hasMore).toBe(true);
    const p2 = await (
      await call(a, `/api/channels/${ch}/messages?limit=10&before=${p1.messages[0].id}`)
    ).json();
    expect(p2.messages.map((m: Message) => m.body)).toEqual(["m0", "m1", "m2"]);
    expect(p2.hasMore).toBe(false);
  });

  it("supports one level of threads", async () => {
    const { login, general, send, call } = setup();
    const a = await login();
    const ch = await general(a);
    const other = (await (await call(a, "/api/channels", { name: "other" })).json()).channel.id;
    const { message: root } = await (await send(a, ch, "root")).json();
    const r1 = await send(a, ch, "reply", root.id);
    expect(r1.status).toBe(201);
    const { message: reply } = await r1.json();

    const page = await (await call(a, `/api/channels/${ch}/messages`)).json();
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0].replyCount).toBe(1);

    const thread = await (await call(a, `/api/channels/${ch}/messages?parentId=${root.id}`)).json();
    expect(thread.messages.map((m: Message) => m.body)).toEqual(["reply"]);

    expect((await send(a, ch, "x", reply.id)).status).toBe(400);
    expect((await send(a, other, "x", root.id)).status).toBe(400);
  });
});

describe("notification rules", () => {
  const base = { message: msg({ authorId: "a" }), members: null, watchers: [], threadUserIds: [] };

  it("notifies watchers, mentions and thread participants once, never the author", () => {
    const targets = notifyTargets({
      ...base,
      message: msg({ authorId: "a", mentions: ["b", "a"] }),
      watchers: ["a", "b"],
      threadUserIds: ["c", "a", "c"],
    });
    expect([...targets].sort()).toEqual(["b", "c"]);
    expect(notifyTargets(base)).toEqual([]);
  });

  it("never notifies people outside a private conversation", () => {
    expect(notifyTargets({ ...base, members: ["a", "b"], watchers: ["b"], threadUserIds: ["z"] })).toEqual(["b"]);
  });

  it("links to the right place", () => {
    const m = msg({ body: "x".repeat(300) });
    expect(notificationFor(m, "alice", { id: "c1", kind: "channel", name: "general" })).toMatchObject({
      title: "alice in #general",
      url: "/#/c/c1",
    });
    const onIssue = notificationFor(m, "alice", { id: "c9", kind: "issue", name: "issue:12" });
    expect(onIssue).toMatchObject({ title: "alice on KAI-12", url: "/#/i/12" });
    expect(onIssue.body).toHaveLength(200);
  });

  it("only lets authors change live messages", () => {
    expect(changeProblem(msg({ authorId: "a" }), "a")).toBeNull();
    expect(changeProblem(msg({ authorId: "a" }), "b")).toMatch(/author/);
    expect(changeProblem(msg({ authorId: "a", deletedAt: 1 }), "a")).toMatch(/deleted/);
  });

  it("turns any input into a safe search query", () => {
    expect(ftsQuery('foo "OR bar*')).toBe('("foo") AND ("OR") AND ("bar"*)');
    expect(ftsQuery(" -()* ")).toBeNull();
  });
});

/** alice, bob and eve, with a DM open between alice and bob. */
async function trio(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup(opts);
  const [a, b, eve] = [await t.login("alice"), await t.login("bob"), await t.login("eve")];
  const snap = await (await t.call(a, "/api/snapshot")).json();
  const idOf = (name: string): string => snap.users.find((u: { name: string }) => u.name === name).id;
  const dm = (await (await t.call(a, "/api/dms", { userId: idOf("bob") })).json()).channel.id as string;
  return { ...t, a, b, eve, dm, idOf, ch: await t.general(a) };
}

describe("direct messages", () => {
  it("opens one conversation per pair, from either side", async () => {
    const { call, b, dm, idOf } = await trio();
    const again = await call(b, "/api/dms", { userId: idOf("alice") });
    expect(again.status).toBe(200);
    expect((await again.json()).channel.id).toBe(dm);
  });

  it("keeps everything about a DM away from everyone else", async () => {
    const { call, send, a, eve, dm, idOf, recorded, notified } = await trio();
    const { message } = await (await send(a, dm, "secret plan")).json();

    expect((await call(eve, `/api/channels/${dm}/messages`)).status).toBe(404);
    expect((await send(eve, dm, "hi")).status).toBe(404);
    expect((await call(eve, `/api/channels/${dm}/read`, {})).status).toBe(404);
    expect((await call(eve, `/api/messages/${message.id}`)).status).toBe(404);
    expect((await call(eve, `/api/messages/${message.id}`, { body: "x" }, "PATCH")).status).toBe(404);
    expect((await call(eve, `/api/messages/${message.id}`, undefined, "DELETE")).status).toBe(404);
    expect((await call(eve, `/api/messages/${message.id}/reactions/👍`, undefined, "PUT")).status).toBe(404);
    expect((await (await call(eve, "/api/search?q=secret")).json()).messages).toEqual([]);
    const snap = await (await call(eve, "/api/snapshot")).json();
    expect(JSON.stringify(snap)).not.toContain(dm);

    const pair = [idOf("alice"), idOf("bob")].sort();
    const dmEvents = recorded.filter((r) => JSON.stringify(r.frame).includes(dm));
    expect(dmEvents.length).toBeGreaterThan(1);
    for (const r of dmEvents) {
      if (r.frame.type === "event" && r.frame.event.type === "inbox.updated") expect(r.audience).toEqual([idOf("bob")]);
      else expect([...r.audience!].sort()).toEqual(pair);
    }
    expect(notified.map((n) => n.to)).toEqual([[idOf("bob")]]);
  });

  it("ignores mentions of people who aren't in the conversation", async () => {
    const { send, a, dm, idOf } = await trio();
    const { message } = await (await send(a, dm, "@eve @bob")).json();
    expect(message.mentions).toEqual([idOf("bob")]);
  });
});

describe("mentions and unread", () => {
  it("counts unread messages and mentions until the channel is read", async () => {
    const { call, send, a, b, ch, recorded, idOf } = await trio();
    const unread = async () => (await (await call(b, "/api/snapshot")).json()).unread[ch];
    await send(a, ch, "hello");
    await send(a, ch, "hey @Bob, look");
    expect(await unread()).toEqual({ count: 2, mentions: 1 });
    await call(b, `/api/channels/${ch}/read`, {});
    expect(await unread()).toBeUndefined();
    expect(recorded.at(-1)).toMatchObject({ audience: [idOf("bob")], frame: { event: { type: "channel.read" } } });
    await send(b, ch, "my own message");
    expect(await unread()).toBeUndefined();
  });

  it("doesn't count history from before someone joined", async () => {
    const { call, send, login, a, ch } = await trio();
    await send(a, ch, "old news");
    const late = await login("late");
    expect((await (await call(late, "/api/snapshot")).json()).unread).toEqual({});
  });

  it("notifies people in a thread", async () => {
    const { send, a, b, eve, ch, notified, idOf } = await trio();
    const { message: root } = await (await send(a, ch, "root")).json();
    await send(b, ch, "one", root.id);
    await send(eve, ch, "two", root.id);
    expect(notified.map((n) => [...n.to].sort())).toEqual([[idOf("alice")], [idOf("alice"), idOf("bob")].sort()]);
  });
});

describe("editing, deleting and reacting", () => {
  it("lets only the author edit, and re-reads mentions", async () => {
    const { call, send, a, b, ch, idOf } = await trio();
    const { message } = await (await send(a, ch, "helo")).json();
    expect((await call(b, `/api/messages/${message.id}`, { body: "hacked" }, "PATCH")).status).toBe(403);
    const edited = (await (await call(a, `/api/messages/${message.id}`, { body: "hello @bob" }, "PATCH")).json()).message;
    expect(edited).toMatchObject({ body: "hello @bob", mentions: [idOf("bob")], version: message.version + 1 });
    expect(edited.editedAt).not.toBeNull();
  });

  it("removes a deleted message's text everywhere, including search and past events", async () => {
    const { db, call, send, a, ch } = await trio();
    const { message } = await (await send(a, ch, "regrettable")).json();
    const res = await call(a, `/api/messages/${message.id}`, undefined, "DELETE");
    expect((await res.json()).message).toMatchObject({ body: "", deletedAt: expect.any(Number) });
    expect((await (await call(a, "/api/search?q=regrettable")).json()).messages).toEqual([]);
    expect(JSON.stringify(db.prepare("SELECT event FROM events").all())).not.toContain("regrettable");
    expect((await call(a, `/api/messages/${message.id}`, undefined, "DELETE")).status).toBe(200);
  });

  it("updates the parent's reply count when replies come and go", async () => {
    const { call, send, a, ch, frames } = await trio();
    const { message: root } = await (await send(a, ch, "root")).json();
    const { message: reply } = await (await send(a, ch, "reply", root.id)).json();
    expect(frames.at(-1)).toMatchObject({ event: { type: "message.updated", message: { id: root.id, replyCount: 1 } } });
    await call(a, `/api/messages/${reply.id}`, undefined, "DELETE");
    expect(frames.at(-1)).toMatchObject({ event: { type: "message.updated", message: { id: root.id, replyCount: 0 } } });
  });

  it("toggles reactions, idempotently", async () => {
    const { call, send, a, b, ch, idOf } = await trio();
    const { message } = await (await send(a, ch, "ship it")).json();
    const path = `/api/messages/${message.id}/reactions/${encodeURIComponent("❤️")}`;
    await call(a, path, undefined, "PUT");
    await call(b, path, undefined, "PUT");
    const twice = (await (await call(b, path, undefined, "PUT")).json()).message;
    expect(twice.reactions).toEqual([{ emoji: "❤️", userIds: [idOf("alice"), idOf("bob")] }]);
    const off = (await (await call(a, path, undefined, "DELETE")).json()).message;
    expect(off.reactions).toEqual([{ emoji: "❤️", userIds: [idOf("bob")] }]);
    expect((await call(a, `/api/messages/${message.id}/reactions/lol`, undefined, "PUT")).status).toBe(400);
  });
});

describe("search", () => {
  it("matches stems and prefixes, and follows edits", async () => {
    const { call, send, a, ch } = await trio();
    const { message } = await (await send(a, ch, "deploying the server")).json();
    const find = async (q: string) =>
      (await (await call(a, `/api/search?q=${encodeURIComponent(q)}`)).json()).messages.map((m: Message) => m.id);
    expect(await find("deploy serv")).toEqual([message.id]);
    expect(await find('"; DROP')).toEqual([]);
    await call(a, `/api/messages/${message.id}`, { body: "nothing here" }, "PATCH");
    expect(await find("deploy")).toEqual([]);
    expect(await find("nothing")).toEqual([message.id]);
  });
});

describe("files", () => {
  const upload = (app: ReturnType<typeof setup>["app"], cookie: string, data: BodyInit, type = "image/png", name = "a.png") =>
    app.request(`/api/files?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { cookie, "content-type": type },
      body: data,
      duplex: "half",
    } as RequestInit);

  /** Tools that find `streams` in a file, convert it by writing "converted", and hear `heard`. Looking at each file waits for `go`. */
  function tools(streams: Probe["streams"] | "broken", heard: () => string | Promise<string> = () => " [BLANK_AUDIO]\n Said.\n") {
    const waiting: (() => void)[] = [];
    const asked: string[] = [];
    const media: MediaTools = {
      ...noTools,
      probe: async () => {
        await new Promise<void>((resolve) => waiting.push(resolve));
        if (streams === "broken") throw new Error("Invalid data");
        return { streams, format: { duration: 5 } };
      },
      convert: async (_path, to, args) => {
        asked.push(args.join(" "));
        writeFileSync(to, "converted");
      },
      transcribe: async () => heard(),
    };
    return { media, asked, go: () => vi.waitFor(() => (expect(waiting).not.toEqual([]), waiting.shift()!())) };
  }

  it("sends a video straight away, and plays it once it's converted", async () => {
    const { media, asked, go } = tools([{ codec_type: "video", codec_name: "hevc", pix_fmt: "yuv420p10le" }, { codec_type: "audio", codec_name: "aac" }]);
    const { app, call, a, b, eve, dm, frames } = await trio({ media });
    const { attachment } = await (await upload(app, a, "from a phone", "video/quicktime", "IMG_1.MOV")).json();
    expect(attachment).toMatchObject({ name: "IMG_1.MOV", state: "processing" });
    const { message } = await (await call(a, `/api/channels/${dm}/messages`, { body: "", clientId: "v1", attachmentIds: [attachment.id] })).json();
    expect(message.attachments[0].state).toBe("processing");

    await go();
    const now = async () => (await (await call(b, `/api/messages/${message.id}`)).json()).message;
    await expect.poll(async () => (await now()).attachments).toEqual([{ id: attachment.id, name: "IMG_1.mp4", type: "video/mp4", size: 9, state: "ready", transcript: "Said." }]);
    expect(asked[0]).toContain("-c:v libx264");
    expect(asked[0]).toContain("-c:a copy");
    expect((await now()).version).toBe(message.version + 2); // playable, then with its transcript
    expect(frames.at(-1)).toMatchObject({ event: { type: "message.updated", message: { id: message.id } } });
    const got = await call(b, `/api/files/${attachment.id}`);
    expect(got.headers.get("content-type")).toBe("video/mp4");
    expect(await got.text()).toBe("converted");
    expect((await call(eve, `/api/files/${attachment.id}`)).status).toBe(404);
  });

  it("offers what it can't convert as a download, and carries on with the next", async () => {
    const { media, go } = tools("broken");
    const { app, call, a, ch } = await trio({ media });
    const ids: string[] = [];
    for (const name of ["one.mp4", "two.mp4"]) ids.push((await (await upload(app, a, "not a video", "video/mp4", name)).json()).attachment.id);
    const { message } = await (await call(a, `/api/channels/${ch}/messages`, { body: "", clientId: "v1", attachmentIds: ids })).json();
    await go();
    await go();
    const states = async () => (await (await call(a, `/api/messages/${message.id}`)).json()).message.attachments;
    const asIs = { type: "application/octet-stream", state: "ready", size: 11 };
    await expect.poll(states).toMatchObject([{ ...asIs, name: "one.mp4" }, { ...asIs, name: "two.mp4" }]);
  });

  it("leaves nothing behind when a video is deleted while it's converted", async () => {
    const { media, go } = tools([{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" }]);
    const { app, call, a, ch, filesDir } = await trio({ media });
    const { attachment } = await (await upload(app, a, "x", "video/mp4", "a.mp4")).json();
    const { message } = await (await call(a, `/api/channels/${ch}/messages`, { body: "", clientId: "v1", attachmentIds: [attachment.id] })).json();
    await call(a, `/api/messages/${message.id}`, undefined, "DELETE");
    await go();
    await new Promise((r) => setTimeout(r, 20));
    expect(readdirSync(filesDir)).toEqual([]);
  });

  it("shrinks pictures for models, one at a time, for those who may see them", async () => {
    let busy = 0;
    const shrink = async (path: string) => {
      expect(++busy).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      busy--;
      const content = readFileSync(path, "utf8");
      if (content === "damaged") throw new Error("Invalid data");
      return Buffer.from(`small ${content}`);
    };
    const { app, call, a, b, eve, dm } = await trio({ media: { ...noTools, shrink } });
    const add = async (content: string, type: string) => (await (await upload(app, a, content, type, "a file")).json()).attachment.id as string;
    const ids = [await add("one", "image/png"), await add("damaged", "image/webp"), await add("two", "image/jpeg"), await add("<svg/>", "image/svg+xml")];
    await call(a, `/api/channels/${dm}/messages`, { body: "", clientId: "p", attachmentIds: ids });
    const seen = await Promise.all(ids.map(async (id) => await call(b, `/api/files/${id}/picture`)));
    expect(seen.map((r) => r.status)).toEqual([200, 422, 200, 400]);
    expect(seen[0]!.headers.get("content-type")).toBe("image/jpeg");
    expect(await seen[2]!.text()).toBe("small two");
    expect((await call(eve, `/api/files/${ids[0]}/picture`)).status).toBe(404);
  });

  it("finishes after a restart what it was converting", async () => {
    const { media, go } = tools([{ codec_type: "audio", codec_name: "opus" }]);
    const { app, a, db, filesDir } = await trio({ media });
    const { attachment } = await (await upload(app, a, "x", "audio/webm;codecs=opus", "note.webm")).json();
    const again = tools([{ codec_type: "audio", codec_name: "opus" }]);
    mediaWork({ db, filesDir, media: again.media, announce: (_file, write) => write() });
    await again.go();
    await expect.poll(() => db.prepare("SELECT name, type, state FROM files WHERE id = ?").get(attachment.id)).toEqual({ name: "note.m4a", type: "audio/mp4", state: "ready" });
    await go();
  });

  it("plays a voice note before it's written out, and finds it by what was said", async () => {
    let say = (_words: string): void => {};
    const { media, go } = tools([{ codec_type: "audio", codec_name: "opus" }], () => new Promise((resolve) => (say = resolve)));
    const { app, call, a, b, eve, dm } = await trio({ media });
    const { attachment } = await (await upload(app, a, "x", "audio/webm", "Voice note")).json();
    const { message } = await (await call(a, `/api/channels/${dm}/messages`, { body: "", clientId: "v1", attachmentIds: [attachment.id] })).json();
    const file = async () => (await (await call(b, `/api/messages/${message.id}`)).json()).message.attachments[0];
    await go();
    await expect.poll(file).toMatchObject({ type: "audio/mp4", state: "transcribing", transcript: null });
    say(" The clinic on Smith Street\n needs new opening hours.\n");
    await expect.poll(file).toMatchObject({ state: "ready", transcript: "The clinic on Smith Street needs new opening hours." });

    const find = async (who: string, q: string) => (await (await call(who, `/api/search?q=${q}`)).json()).messages.map((m: Message) => m.id);
    expect(await find(b, "clinic+opening")).toEqual([message.id]);
    expect(await find(eve, "clinic")).toEqual([]);
    await call(a, `/api/messages/${message.id}`, undefined, "DELETE");
    expect(await find(b, "clinic")).toEqual([]);
  });

  it("keeps a recording playable when it can't be written out", async () => {
    const { media, go } = tools([{ codec_type: "audio", codec_name: "opus" }], () => Promise.reject(new Error("out of memory")));
    const { app, a, db } = await trio({ media });
    const { attachment } = await (await upload(app, a, "x", "audio/webm", "Voice note")).json();
    await go();
    await expect.poll(() => db.prepare("SELECT type, state, transcript FROM files WHERE id = ?").get(attachment.id)).toEqual({ type: "audio/mp4", state: "ready", transcript: null });
  });

  it("doesn't hold up a voice note behind a video", async () => {
    const { media } = tools([]);
    const busy: MediaTools = {
      ...media,
      probe: async (path) => (readFileSync(path, "utf8") === "video" ? new Promise<Probe>(() => {}) : { streams: [{ codec_type: "audio", codec_name: "opus" }], format: {} }),
    };
    const { app, a, db } = await trio({ media: busy });
    await upload(app, a, "video", "video/mp4", "long.mp4");
    await upload(app, a, "note", "audio/webm", "Voice note");
    const names = () => (db.prepare("SELECT name FROM files WHERE state = 'ready'").all() as { name: string }[]).map((f) => f.name);
    await expect.poll(names).toEqual(["Voice note.m4a"]);
  });

  it("hands over the part a player asks for", async () => {
    const { app, call, a } = await trio();
    const { attachment } = await (await upload(app, a, "0123456789", "video/mp4", "a.mp4")).json();
    const part = async (range: string) => {
      const res = await app.request(`/api/files/${attachment.id}`, { headers: { cookie: a, range } });
      return [res.status, res.headers.get("content-range"), res.headers.get("content-length"), await res.text()];
    };
    expect(await part("bytes=0-1")).toEqual([206, "bytes 0-1/10", "2", "01"]);
    expect(await part("bytes=7-")).toEqual([206, "bytes 7-9/10", "3", "789"]);
    expect(await part("bytes=-2")).toEqual([206, "bytes 8-9/10", "2", "89"]);
    expect(await part("bytes=5-99")).toEqual([206, "bytes 5-9/10", "5", "56789"]);
    expect((await part("bytes=10-")).slice(0, 2)).toEqual([416, "bytes */10"]);
    expect((await part("bytes=0-1,4-5"))[0]).toBe(200);
    expect((await call(a, `/api/files/${attachment.id}`)).headers.get("accept-ranges")).toBe("bytes");
  });

  it("attaches uploads to a message, visible only where the message is", async () => {
    const { app, call, a, b, eve, dm, filesDir } = await trio();
    const { attachment } = await (await upload(app, a, "pixels")).json();
    expect((await call(b, `/api/files/${attachment.id}`)).status).toBe(404); // not sent yet

    const body = { body: "", clientId: "f1", attachmentIds: [attachment.id] };
    const { message } = await (await call(a, `/api/channels/${dm}/messages`, body)).json();
    expect(message.attachments).toEqual([{ id: attachment.id, name: "a.png", type: "image/png", size: 6, state: "ready", transcript: null }]);
    const got = await call(b, `/api/files/${attachment.id}`);
    expect(await got.text()).toBe("pixels");
    expect((await call(eve, `/api/files/${attachment.id}`)).status).toBe(404);

    await call(a, `/api/messages/${message.id}`, undefined, "DELETE");
    expect((await call(b, `/api/files/${attachment.id}`)).status).toBe(404);
    expect(readdirSync(filesDir)).toEqual([]);
  });

  it("never serves scriptable files as pages", async () => {
    const { app, call, a } = await trio();
    for (const type of ["image/svg+xml", "text/html"]) {
      const { attachment } = await (await upload(app, a, "<script>", type, "x.svg")).json();
      const res = await call(a, `/api/files/${attachment.id}`);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
    }
  });

  it("rejects other people's uploads, reuse, empty files and oversized files", async () => {
    const { app, call, a, b, ch, filesDir } = await trio();
    const { attachment } = await (await upload(app, a, "x")).json();
    const sendWith = (who: string, clientId: string) =>
      call(who, `/api/channels/${ch}/messages`, { body: "", clientId, attachmentIds: [attachment.id] });
    expect((await sendWith(b, "1")).status).toBe(400);
    expect((await sendWith(a, "2")).status).toBe(201);
    expect((await sendWith(a, "3")).status).toBe(400);
    expect((await upload(app, a, "")).status).toBe(400);
    const piece = new Uint8Array(8 * 1024 * 1024);
    let sent = 0;
    const endless = new ReadableStream({ pull: (to) => (sent++ < 40 ? to.enqueue(piece) : to.close()) });
    expect((await upload(app, a, endless)).status).toBe(413);
    expect(readdirSync(filesDir)).toEqual([attachment.id]);
  }, 30_000); // writes 200 MB
});
