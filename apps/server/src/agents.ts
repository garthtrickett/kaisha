/**
 * Agents slice: teammates that aren't people. Each is a user with its own name,
 * a key instead of a sign-in, and a person it belongs to who decides what it
 * may see. Everything else (mentions, assigning, messages) treats it like anyone.
 */
import { AgentAccess, CreateAgentRequest, UpdateAgentRequest, type Agent, type User } from "@kaisha/protocol";
import { Hono } from "hono";
import { activeUsers, getUser, hashToken, userByName, type AuthedEnv } from "./auth";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId, newToken } from "./id";
import { recordEvent, type Broadcaster, type Recorded } from "./sync";

const SUPPORT_LEVELS = AgentAccess.shape.support.options;

type AgentRow = { user_id: string; support: number; email: number; last_used_at: number | null };
const toAgent = (db: Db, r: AgentRow): Agent => ({
  user: getUser(db, r.user_id)!,
  access: { support: SUPPORT_LEVELS[r.support] ?? "none", email: r.email === 1 },
  lastUsedAt: r.last_used_at,
});

export function agentForKey(db: Db, key: string): Agent | null {
  const row = db
    .prepare("UPDATE agents SET last_used_at = ? WHERE key_hash = ? RETURNING *")
    .get(Date.now(), hashToken(key)) as AgentRow | undefined;
  return row ? toAgent(db, row) : null;
}

/** Everyone who deals with customers: all people, and the agents that may. */
export function supportTeam(db: Db): string[] {
  const agents = new Set(
    (db.prepare("SELECT user_id FROM agents WHERE support > 0").all() as { user_id: string }[]).map((r) => r.user_id),
  );
  return activeUsers(db)
    .filter((u) => u.agentOf === null || agents.has(u.id))
    .map((u) => u.id);
}

function agentsOf(db: Db, ownerId: string): Agent[] {
  const rows = db
    .prepare(
      `SELECT a.* FROM agents a JOIN users u ON u.id = a.user_id
       WHERE u.agent_of = ? AND u.removed_at IS NULL ORDER BY u.name`,
    )
    .all(ownerId) as AgentRow[];
  return rows.map((r) => toAgent(db, r));
}

function saveAccess(db: Db, id: string, { support, email }: AgentAccess): void {
  db.prepare("UPDATE agents SET support = ?, email = ? WHERE user_id = ?").run(SUPPORT_LEVELS.indexOf(support), email ? 1 : 0, id);
}

/** Whatever used the old key stops working. */
function newKey(db: Db, id: string): string {
  const key = `kaisha_${newToken()}`;
  db.prepare("UPDATE agents SET key_hash = ? WHERE user_id = ?").run(hashToken(key), id);
  return key;
}

const agentById = (db: Db, id: string): Agent =>
  toAgent(db, db.prepare("SELECT * FROM agents WHERE user_id = ?").get(id) as AgentRow);

/** Adding one you removed brings it back, with everything it wrote. */
export function createAgent(
  db: Db,
  ownerId: string,
  name: string,
  access: AgentAccess,
): { agent: Agent; key: string; recorded: Recorded } {
  const holder = userByName(db, name);
  if (holder && !(holder.removed && holder.agentOf === ownerId)) throw new HttpError(409, `The name ${holder.name} is taken`);
  return transaction(db, () => {
    const id = holder?.id ?? newId();
    if (holder) db.prepare("UPDATE users SET removed_at = NULL WHERE id = ?").run(id);
    else {
      db.prepare("INSERT INTO users (id, name, created_at, agent_of) VALUES (?, ?, ?, ?)").run(id, name, Date.now(), ownerId);
      db.prepare("INSERT INTO agents (user_id, support, email) VALUES (?, 0, 0)").run(id);
    }
    saveAccess(db, id, access);
    const key = newKey(db, id);
    const agent = agentById(db, id);
    return { agent, key, recorded: recordEvent(db, { type: holder ? "user.updated" : "user.joined", user: agent.user }) };
  });
}

export function agentRoutes({ db, live }: { db: Db; live: Broadcaster }) {
  function ownAgent(id: string, owner: User): User {
    const user = getUser(db, id);
    if (!user || user.removed || user.agentOf !== owner.id) throw new HttpError(404, "Agent not found");
    return user;
  }

  return new Hono<AuthedEnv>()
    .use(async (c, next) => {
      // Otherwise a leaked key could give itself more access, or make more keys.
      if (c.get("user").agentOf) throw new HttpError(403, "Only people can manage agents, in Kaisha's settings");
      await next();
    })
    .get("/", (c) => c.json({ agents: agentsOf(db, c.get("user").id) }))

    .post("/", async (c) => {
      const { name, access } = await parseBody(c, CreateAgentRequest);
      const { agent, key, recorded } = createAgent(db, c.get("user").id, name, access);
      live.broadcast(recorded);
      return c.json({ agent, key }, 201);
    })

    .patch("/:id", async (c) => {
      const { access } = await parseBody(c, UpdateAgentRequest);
      const { id } = ownAgent(c.req.param("id"), c.get("user"));
      saveAccess(db, id, access);
      live.disconnect(id);
      return c.json({ agent: agentById(db, id) });
    })

    .post("/:id/key", (c) => {
      const { id } = ownAgent(c.req.param("id"), c.get("user"));
      const key = newKey(db, id);
      live.disconnect(id);
      return c.json({ agent: agentById(db, id), key });
    })

    .delete("/:id", (c) => {
      const before = ownAgent(c.req.param("id"), c.get("user"));
      const recorded = transaction(db, () => {
        db.prepare("UPDATE agents SET key_hash = NULL, support = 0, email = 0 WHERE user_id = ?").run(before.id);
        db.prepare("UPDATE users SET removed_at = ? WHERE id = ?").run(Date.now(), before.id);
        return recordEvent(db, { type: "user.updated", user: { ...before, removed: true } });
      });
      live.disconnect(before.id);
      live.broadcast(recorded);
      return c.json({ ok: true });
    });
}
