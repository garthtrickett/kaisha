/** Auth slice: users, sessions and (for now) name-only dev sign-in. */
import { createHash } from "node:crypto";
import { DevLoginRequest, SESSION_COOKIE, type User } from "@kaisha/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId, newToken } from "./id";
import { recordEvent, type Broadcaster } from "./sync";

export type AuthedEnv = { Variables: { user: User } };

type UserRow = { id: string; name: string; created_at: number };
const toUser = (r: UserRow): User => ({ id: r.id, name: r.name, createdAt: r.created_at });

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function listUsers(db: Db): User[] {
  return (db.prepare("SELECT id, name, created_at FROM users ORDER BY name").all() as UserRow[]).map(
    toUser,
  );
}

export function userForToken(db: Db, token: string): User | null {
  const row = db
    .prepare(
      `SELECT u.id, u.name, u.created_at FROM sessions s
       JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    )
    .get(hashToken(token)) as UserRow | undefined;
  return row ? toUser(row) : null;
}

export const requireUser =
  (db: Db): MiddlewareHandler<AuthedEnv> =>
  async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE);
    const user = token ? userForToken(db, token) : null;
    if (!user) throw new HttpError(401, "Not signed in");
    c.set("user", user);
    await next();
  };

export function authRoutes(deps: {
  db: Db;
  live: Broadcaster;
  devLogin: boolean;
  secureCookies: boolean;
}) {
  const { db, live } = deps;

  return new Hono()
    .post("/dev-login", async (c) => {
      if (!deps.devLogin) throw new HttpError(404, "Dev login is disabled");
      const { name } = await parseBody(c, DevLoginRequest);

      const existing = db
        .prepare("SELECT id, name, created_at FROM users WHERE name = ?")
        .get(name) as UserRow | undefined;
      let user: User;
      if (existing) {
        user = toUser(existing);
      } else {
        user = { id: newId(), name, createdAt: Date.now() };
        const created = user;
        const frame = transaction(db, () => {
          db.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)").run(
            created.id,
            created.name,
            created.createdAt,
          );
          return recordEvent(db, { type: "user.joined", user: created });
        });
        live.broadcast(frame);
      }

      const token = newToken();
      db.prepare("INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)").run(
        hashToken(token),
        user.id,
        Date.now(),
      );
      setCookie(c, SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: "Lax",
        secure: deps.secureCookies,
        path: "/",
        maxAge: 60 * 60 * 24 * 90,
      });
      return c.json({ user });
    })
    .post("/logout", (c) => {
      const token = getCookie(c, SESSION_COOKIE);
      if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.json({ ok: true });
    });
}
