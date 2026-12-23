import { describe, expect, it } from "vitest";
import { isAllowed, nameFromEmail, revokeDisallowedSessions } from "../src/auth";
import { setup } from "./helpers";

describe("auth", () => {
  it("rejects requests without a session", async () => {
    const { app } = setup();
    expect((await app.request("/api/snapshot")).status).toBe(401);
  });

  it("sets an HttpOnly session cookie", async () => {
    const { app } = setup();
    const res = await app.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice" }),
    });
    expect(res.headers.get("set-cookie")).toMatch(/kaisha_session=.+HttpOnly/);
  });

  it("reuses the user for the same name and announces new users once", async () => {
    const { login, call, frames } = setup();
    const a = await login("alice");
    await login("Alice");
    const snap = await (await call(a, "/api/snapshot")).json();
    expect(snap.me.name).toBe("alice");
    expect(snap.users).toHaveLength(1);
    expect(frames.filter((f) => f.type === "event" && f.event.type === "user.joined")).toHaveLength(1);
  });

  it("logs out", async () => {
    const { login, call } = setup();
    const a = await login();
    await call(a, "/api/auth/logout", {});
    expect((await call(a, "/api/me")).status).toBe(401);
  });

  it("can disable dev login", async () => {
    const { app } = setup({ devLogin: false });
    const res = await app.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "mallory" }),
    });
    expect(res.status).toBe(404);
  });

  it("stores only a hash of the session token", async () => {
    const { db, login } = setup();
    const token = (await login()).split("=")[1]!;
    const rows = db.prepare("SELECT token_hash FROM sessions").all() as { token_hash: string }[];
    expect(rows.map((r) => r.token_hash)).not.toContain(token);
  });
});

describe("magic links", () => {
  const post = (app: ReturnType<typeof setup>["app"], path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const tokenIn = (text: string) => /#\/signin\/(\S+)/.exec(text)![1]!;

  it("signs in an allowed address, once per link", async () => {
    const { app, mail, call } = setup({ devLogin: false, allowedEmails: ["@team.test"] });
    expect((await post(app, "/api/auth/link", { email: " Jo.Smith@Team.test " })).status).toBe(200);
    expect(mail[0]!.to).toBe("jo.smith@team.test");
    expect(mail[0]!.text).toContain("http://kaisha.test/#/signin/");

    const token = tokenIn(mail[0]!.text);
    const res = await post(app, "/api/auth/verify", { token });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    expect((await (await call(cookie, "/api/me")).json()).user.name).toBe("jo.smith");
    expect((await post(app, "/api/auth/verify", { token })).status).toBe(400);
  });

  it("returns the same account on the next sign-in", async () => {
    const { app, mail } = setup({ allowedEmails: ["jo@team.test"] });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      await post(app, "/api/auth/link", { email: "jo@team.test" });
      ids.push((await (await post(app, "/api/auth/verify", { token: tokenIn(mail[i]!.text) })).json()).user.id);
    }
    expect(ids[0]).toBe(ids[1]);
  });

  it("answers strangers the same way but sends nothing", async () => {
    const { app, mail } = setup({ allowedEmails: ["@team.test"] });
    const known = await post(app, "/api/auth/link", { email: "jo@team.test" });
    const stranger = await post(app, "/api/auth/link", { email: "eve@evil.test" });
    expect([stranger.status, await stranger.text()]).toEqual([known.status, await known.text()]);
    expect(mail.map((m) => m.to)).toEqual(["jo@team.test"]);
  });

  it("limits how many links one address can be sent", async () => {
    const { app, mail } = setup({ allowedEmails: ["@team.test"] });
    for (let i = 0; i < 8; i++) await post(app, "/api/auth/link", { email: "jo@team.test" });
    expect(mail).toHaveLength(5);
  });

  it("rejects expired links", async () => {
    const { app, db, mail } = setup({ allowedEmails: ["@team.test"] });
    await post(app, "/api/auth/link", { email: "jo@team.test" });
    db.prepare("UPDATE login_links SET created_at = created_at - ?").run(16 * 60_000);
    expect((await post(app, "/api/auth/verify", { token: tokenIn(mail[0]!.text) })).status).toBe(400);
  });

  it("signs people out when they leave the allowlist", async () => {
    const { app, db, mail, call } = setup({ allowedEmails: ["@team.test"] });
    await post(app, "/api/auth/link", { email: "jo@team.test" });
    const res = await post(app, "/api/auth/verify", { token: tokenIn(mail[0]!.text) });
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    revokeDisallowedSessions(db, ["@team.test"], false);
    expect((await call(cookie, "/api/me")).status).toBe(200);
    revokeDisallowedSessions(db, ["someone@team.test"], false);
    expect((await call(cookie, "/api/me")).status).toBe(401);
  });

  it("matches whole domains and exact addresses only", () => {
    expect(isAllowed("a@team.test", ["@team.test"])).toBe(true);
    expect(isAllowed("a@evilteam.test", ["@team.test"])).toBe(false);
    expect(isAllowed("a@sub.team.test", ["@team.test"])).toBe(false);
    expect(isAllowed("xa@team.test", ["a@team.test"])).toBe(false);
  });

  it("derives a free name from the address", () => {
    expect(nameFromEmail("jo+work@x.test", [])).toBe("jo");
    expect(nameFromEmail("jo@x.test", ["Jo", "jo2"])).toBe("jo3");
    expect(nameFromEmail("..@x.test", [])).toBe("user");
  });
});

describe("renaming", () => {
  it("announces the new name and rejects taken ones", async () => {
    const { login, call, frames } = setup();
    const a = await login("alice");
    await login("bob");
    expect((await call(a, "/api/me", { name: "Bob" })).status).toBe(409);
    expect((await call(a, "/api/me", { name: "two words" })).status).toBe(400);
    expect((await call(a, "/api/me", { name: "ali" })).status).toBe(200);
    expect(frames.at(-1)).toMatchObject({ event: { type: "user.updated", user: { name: "ali" } } });
  });
});
