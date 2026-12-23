/** Auth slice: users, sessions and magic-link sign-in. */
import { createHash } from "node:crypto";
import {
  DevLoginRequest,
  LinkRequest,
  RenameRequest,
  SESSION_COOKIE,
  VerifyLinkRequest,
  type AgentAccess,
  type AuthConfig,
  type User,
} from "@kaisha/protocol";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId, newToken } from "./id";
import type { SendMail } from "./mail";
import { recordEvent, type Broadcaster } from "./sync";

/** Who is asking, and what they may see. */
export type Viewer = Readonly<{
  user: User;
  /** Customers and their requests. */
  support: AgentAccess["support"];
  /** Whose email this is about: their own or, for an agent, its person's. */
  mailUserId: string | null;
}>;
export type AuthedEnv = { Variables: Viewer };

export interface AuthDeps {
  db: Db;
  live: Broadcaster;
  sendMail: SendMail;
  /** Public URL of the app; sign-in links point here. */
  appUrl: string;
  /** Who may sign in: full addresses, or "@example.com" for a whole domain. */
  allowedEmails: readonly string[];
  /** Name-only sign-in, for development. */
  devLogin: boolean;
}

const LINK_TTL_MS = 15 * 60_000;
const MAX_LINKS_PER_WINDOW = 5;

// --- Pure rules ---

export function isAllowed(email: string, allowed: readonly string[]): boolean {
  const e = email.toLowerCase();
  return allowed.some((a) => (a.startsWith("@") ? e.endsWith(a.toLowerCase()) : e === a.toLowerCase()));
}

export const parseAllowed = (raw: string | undefined): readonly string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** A free handle based on the address: "jo.smith+x@…" → "jo.smith", then "jo.smith2", … */
export function nameFromEmail(email: string, taken: readonly string[]): string {
  const base =
    email
      .split("@")[0]!
      .split("+")[0]!
      .replace(/[^\p{L}\p{N}._-]/gu, "")
      .slice(0, 30)
      .replace(/^[._-]+|[._-]+$/g, "") || "user";
  const used = new Set(taken.map((t) => t.toLowerCase()));
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}${n}`;
  return name;
}

// --- Queries ---

type UserRow = { id: string; name: string; created_at: number; agent_of: string | null; removed_at: number | null };
const USER = "u.id, u.name, u.created_at, u.agent_of, u.removed_at";
const toUser = (r: UserRow): User => ({
  id: r.id,
  name: r.name,
  createdAt: r.created_at,
  agentOf: r.agent_of,
  removed: r.removed_at !== null,
});

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function emailOf(db: Db, userId: string): string | null {
  const row = db.prepare("SELECT email FROM users WHERE id = ?").get(userId) as { email: string | null } | undefined;
  return row?.email ?? null;
}

export function listUsers(db: Db): User[] {
  return (db.prepare(`SELECT ${USER} FROM users u ORDER BY u.name`).all() as UserRow[]).map(toUser);
}

/** Everyone who can be mentioned, assigned or written to. Removed agents only live on in what they wrote. */
export const activeUsers = (db: Db): User[] => listUsers(db).filter((u) => !u.removed);

export function getUser(db: Db, id: string): User | null {
  const row = db.prepare(`SELECT ${USER} FROM users u WHERE u.id = ?`).get(id) as UserRow | undefined;
  return row ? toUser(row) : null;
}

export function userByName(db: Db, name: string): User | null {
  const row = db.prepare(`SELECT ${USER} FROM users u WHERE u.name = ?`).get(name) as UserRow | undefined;
  return row ? toUser(row) : null;
}

export function userByEmail(db: Db, email: string): User | null {
  const row = db.prepare(`SELECT ${USER} FROM users u WHERE u.email = ?`).get(email) as UserRow | undefined;
  return row ? toUser(row) : null;
}

export function userForToken(db: Db, token: string): User | null {
  const row = db
    .prepare(
      `SELECT ${USER} FROM sessions s
       JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    )
    .get(hashToken(token)) as UserRow | undefined;
  return row ? toUser(row) : null;
}

/**
 * Ends sessions, agents' keys and notifications of people no longer on the allowlist. Run at startup, which is
 * the only time the allowlist can change.
 */
export function revokeDisallowedSessions(db: Db, allowed: readonly string[], devLogin: boolean): void {
  const users = db.prepare("SELECT id, email FROM users WHERE agent_of IS NULL").all() as { id: string; email: string | null }[];
  for (const u of users) {
    const ok = u.email === null ? devLogin : isAllowed(u.email, allowed);
    if (ok) continue;
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(u.id);
    db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(u.id);
    db.prepare("UPDATE agents SET key_hash = NULL WHERE user_id IN (SELECT id FROM users WHERE agent_of = ?)").run(u.id);
  }
}

// --- Routes ---

/** Routes that work without a session. */
export function authRoutes(deps: AuthDeps) {
  const { db, live } = deps;

  function createUser(name: string, email: string | null): User {
    const user: User = { id: newId(), name, createdAt: Date.now(), agentOf: null, removed: false };
    const frame = transaction(db, () => {
      db.prepare("INSERT INTO users (id, name, email, created_at) VALUES (?, ?, ?, ?)").run(
        user.id,
        user.name,
        email,
        user.createdAt,
      );
      return recordEvent(db, { type: "user.joined", user });
    });
    live.broadcast(frame);
    return user;
  }

  function startSession(c: Context, user: User): void {
    const token = newToken();
    db.prepare("INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)").run(
      hashToken(token),
      user.id,
      Date.now(),
    );
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "Lax",
      secure: deps.appUrl.startsWith("https:"),
      path: "/",
      maxAge: 60 * 60 * 24 * 90,
    });
  }

  return new Hono()
    .get("/config", (c) => c.json<AuthConfig>({ devLogin: deps.devLogin }))

    .post("/link", async (c) => {
      const { email } = await parseBody(c, LinkRequest);
      const since = Date.now() - LINK_TTL_MS;
      db.prepare("DELETE FROM login_links WHERE created_at < ?").run(since);
      const { n } = db.prepare("SELECT COUNT(*) AS n FROM login_links WHERE email = ?").get(email) as { n: number };

      if (isAllowed(email, deps.allowedEmails) && n < MAX_LINKS_PER_WINDOW) {
        const token = newToken();
        db.prepare("INSERT INTO login_links (token_hash, email, created_at) VALUES (?, ?, ?)").run(
          hashToken(token),
          email,
          Date.now(),
        );
        // Not awaited: response time must not reveal who is on the team.
        deps
          .sendMail({
            to: email,
            subject: "Sign in to Kaisha",
            text: `Open this link to sign in. It works once and expires in 15 minutes.\n\n${deps.appUrl}/#/signin/${token}\n\nIf you didn't ask for this, ignore this email.`,
          })
          .catch((err: unknown) => console.error("Could not send sign-in email:", err));
      }
      return c.json({ ok: true });
    })

    .post("/verify", async (c) => {
      const { token } = await parseBody(c, VerifyLinkRequest);
      const link = db
        .prepare("DELETE FROM login_links WHERE token_hash = ? RETURNING email, created_at")
        .get(hashToken(token)) as { email: string; created_at: number } | undefined;
      if (!link || link.created_at < Date.now() - LINK_TTL_MS || !isAllowed(link.email, deps.allowedEmails)) {
        throw new HttpError(400, "This link has expired or was already used. Request a new one.");
      }
      const user =
        userByEmail(db, link.email) ??
        createUser(nameFromEmail(link.email, listUsers(db).map((u) => u.name)), link.email);
      startSession(c, user);
      return c.json({ user });
    })

    .post("/dev-login", async (c) => {
      if (!deps.devLogin) throw new HttpError(404, "Dev login is disabled");
      const { name } = await parseBody(c, DevLoginRequest);
      const user = userByName(db, name) ?? createUser(name, null);
      if (user.agentOf) throw new HttpError(400, "That's an agent");
      startSession(c, user);
      return c.json({ user });
    })

    .post("/logout", (c) => {
      const token = getCookie(c, SESSION_COOKIE);
      if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.json({ ok: true });
    });
}

/** The signed-in user's own account. */
export function meRoutes({ db, live }: { db: Db; live: Broadcaster }) {
  return new Hono<AuthedEnv>()
    .get("/", (c) => c.json({ user: c.get("user"), access: { support: c.get("support"), email: c.get("mailUserId") !== null } }))
    .post("/", async (c) => {
      const { name } = await parseBody(c, RenameRequest);
      const me = c.get("user");
      const holder = userByName(db, name);
      if (holder && holder.id !== me.id) throw new HttpError(409, `The name ${name} is taken`);
      const user: User = { ...me, name };
      const frame = transaction(db, () => {
        db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name, me.id);
        return recordEvent(db, { type: "user.updated", user });
      });
      live.broadcast(frame);
      return c.json({ user });
    });
}
