import { describe, expect, it } from "vitest";
import { revokeDisallowedSessions } from "../src/auth";
import { documentedRoutes } from "../src/reference";
import { setup } from "./helpers";

async function agent() {
  const t = setup();
  const alice = await t.login("alice");
  const made = await (await t.call(alice, "/api/keys", { name: "Agent" })).json();
  const secret = made.secret as string;
  const api = (path: string, body?: unknown, method?: string, key = secret) =>
    t.app.request(path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...t, alice, secret, keyId: made.key.id as string, api };
}

describe("API for agents", () => {
  it("describes every route a key can call, and no others", () => {
    const { app } = setup();
    const routes = app.routes
      .filter((r) => r.method !== "ALL" && !/^\/api\/(auth|support|health|docs|keys)/.test(r.path))
      .map((r) => `${r.method} ${r.path}`);
    expect([...documentedRoutes].sort()).toEqual([...new Set(routes)].sort());
  });

  it("serves the reference to anyone, with each body's fields", async () => {
    const { app } = setup();
    const res = await app.request("/api/docs");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Base URL: http://kaisha.test");
    expect(text).toMatch(/POST \/api\/customers\n[\s\S]*?"required":\["company","name","email"\]/);
  });

  it("acts as whoever made the key", async () => {
    const { api, alice, call, general } = await agent();
    const channel = await general(alice);
    const { message } = await (await api(`/api/channels/${channel}/messages`, { body: "From my agent", clientId: "1" })).json();
    expect(message.authorId).toBe((await (await call(alice, "/api/me")).json()).user.id);
    expect((await api("/api/customers", { company: "Clinic", name: "Cleo", email: "cleo@clinic.test" })).status).toBe(201);
  });

  it("answers what changed since a snapshot", async () => {
    const { api } = await agent();
    const { seq } = await (await api("/api/snapshot")).json();
    await api("/api/issues", { title: "Look into it" });
    const events = await (await api(`/api/events?after=${seq}`)).json();
    expect(events.frames.map((f: { event: { type: string } }) => f.event.type)).toEqual(["issue.created"]);
    expect(await (await api(`/api/events?after=${events.seq}`)).json()).toEqual({ frames: [], seq: events.seq });
    expect((await api("/api/events")).status).toBe(400);
  });

  it("can't make, list or delete keys with a key", async () => {
    const { api, keyId } = await agent();
    expect((await api("/api/keys", { name: "More" })).status).toBe(403);
    expect((await api("/api/keys")).status).toBe(403);
    expect((await api(`/api/keys/${keyId}`, undefined, "DELETE")).status).toBe(403);
  });

  it("refuses wrong and deleted keys, even with a good session", async () => {
    const { api, app, alice, login, call, keyId, secret } = await agent();
    expect((await api("/api/me", undefined, "GET", "nope")).status).toBe(401);
    const both = await app.request("/api/me", { headers: { cookie: alice, authorization: "Bearer nope" } });
    expect(both.status).toBe(401);
    // Only their owner can delete them.
    await call(await login("bob"), `/api/keys/${keyId}`, undefined, "DELETE");
    expect((await api("/api/me")).status).toBe(200);
    await call(alice, `/api/keys/${keyId}`, undefined, "DELETE");
    expect((await api("/api/me", undefined, "GET", secret)).status).toBe(401);
  });

  it("keeps only a hash, and shows the owner when it was used", async () => {
    const { api, alice, login, call, db, secret } = await agent();
    expect(JSON.stringify(db.prepare("SELECT * FROM api_keys").all())).not.toContain(secret);
    const list = async (who: string) => (await (await call(who, "/api/keys")).json()).keys;
    expect(await list(alice)).toMatchObject([{ name: "Agent", lastUsedAt: null }]);
    await api("/api/me");
    expect((await list(alice))[0].lastUsedAt).toBeGreaterThan(0);
    expect(await list(await login("bob"))).toEqual([]);
  });

  it("stops working when its owner leaves the team", async () => {
    const { api, db } = await agent();
    revokeDisallowedSessions(db, [], false);
    expect((await api("/api/me")).status).toBe(401);
  });
});
