import { describe, expect, it } from "vitest";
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
