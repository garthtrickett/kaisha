/** Issues slice. Each issue has its own channel, so comments are chat messages. */
import {
  CreateIssueRequest,
  ISSUE_PREFIX,
  UpdateIssueRequest,
  lineNaming,
  newlyNamed,
  type Issue,
  type IssuePatch,
  type User,
} from "@kaisha/protocol";
import { Hono } from "hono";
import { activeUsers, type AuthedEnv } from "./auth";
import { insertChannel, setWatchers } from "./chat";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId } from "./id";
import { deliver } from "./inbox";
import { withNames } from "./names";
import { excerpt, type Notification, type Notify } from "./push";
import { recordEvent, type Broadcaster, type Recorded } from "./sync";

// --- Pure rules ---

/** People notified about comments: whoever opened it and whoever is on it. */
export const issueWatchers = (issue: Pick<Issue, "creatorId" | "assigneeId">): readonly string[] => [
  ...new Set([issue.creatorId, ...(issue.assigneeId ? [issue.assigneeId] : [])]),
];

type Told = Readonly<{ userId: string; why: "assigned" | "named" }>;

/** Who should hear about a change somebody else made: whoever was put on the issue, and whoever its description newly names. */
export function whoToTell(before: Pick<Issue, "assigneeId" | "description"> | null, issue: Issue, users: readonly User[], actorId: string): readonly Told[] {
  const { assigneeId } = issue;
  const assignee = assigneeId === (before?.assigneeId ?? null) || assigneeId === actorId ? null : assigneeId;
  const named = newlyNamed(before?.description ?? "", issue.description, users, actorId).filter((id) => id !== assignee);
  return [...(assignee ? [{ userId: assignee, why: "assigned" as const }] : []), ...named.map((userId) => ({ userId, why: "named" as const }))];
}

const notificationFor = (why: Told["why"], issue: Issue, actor: User, body: string): Notification => ({
  title: `${actor.name} ${why === "assigned" ? "assigned you" : "mentioned you in"} ${ISSUE_PREFIX}-${issue.number}`,
  body,
  url: `/#/i/${issue.number}`,
  tag: issue.id,
});

// --- Queries ---

type IssueRow = {
  id: string;
  version: number;
  number: number;
  title: string;
  description: string;
  status: Issue["status"];
  priority: Issue["priority"];
  assignee_id: string | null;
  labels: string;
  creator_id: string;
  channel_id: string;
  source: string | null;
  created_at: number;
  updated_at: number;
};
const toIssue = (r: IssueRow): Issue => ({
  id: r.id,
  version: r.version,
  number: r.number,
  title: r.title,
  description: r.description,
  status: r.status,
  priority: r.priority,
  assigneeId: r.assignee_id,
  labels: JSON.parse(r.labels) as string[],
  creatorId: r.creator_id,
  channelId: r.channel_id,
  source: r.source ? (JSON.parse(r.source) as Issue["source"]) : null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function listIssues(db: Db): Issue[] {
  return (db.prepare("SELECT * FROM issues ORDER BY number").all() as IssueRow[]).map(toIssue);
}

function getIssue(db: Db, id: string): Issue | null {
  const row = db.prepare("SELECT * FROM issues WHERE id = ?").get(id) as IssueRow | undefined;
  return row ? toIssue(row) : null;
}

/** Writes the editable fields; `issue` already holds the final values. */
function updateIssue(db: Db, issue: Issue): void {
  db.prepare(
    `UPDATE issues SET version = ?, title = ?, description = ?, status = ?, priority = ?,
       assignee_id = ?, labels = ?, updated_at = ? WHERE id = ?`,
  ).run(
    issue.version,
    issue.title,
    issue.description,
    issue.status,
    issue.priority,
    issue.assigneeId,
    JSON.stringify(issue.labels),
    issue.updatedAt,
    issue.id,
  );
}

export function issueByNumber(db: Db, number: number): Issue | null {
  const row = db.prepare("SELECT * FROM issues WHERE number = ?").get(number) as IssueRow | undefined;
  return row ? toIssue(row) : null;
}

/** For changes nobody made by hand. Call inside a transaction, then broadcast the result after commit. */
export function setIssueStatus(db: Db, before: Issue, status: Issue["status"]): Recorded {
  const issue: Issue = { ...before, status, version: before.version + 1, updatedAt: Date.now() };
  updateIssue(db, issue);
  return recordEvent(db, { type: "issue.updated", issue });
}

// --- Routes ---

export function issueRoutes({ db, live, notify }: { db: Db; live: Broadcaster; notify: Notify }) {
  function checkAssignee({ assigneeId }: IssuePatch): void {
    if (assigneeId && !activeUsers(db).some((u) => u.id === assigneeId)) throw new HttpError(400, "No such person");
  }

  /** Inside the transaction that saves `issue`: logs it, and puts it in the inbox of whoever should hear. */
  function record(type: "issue.created" | "issue.updated", issue: Issue, told: readonly Told[], actor: User): readonly Recorded[] {
    const { channelId } = issue;
    const saved = recordEvent(db, { type, issue });
    const about = { actorId: actor.id, channelId, threadId: null };
    return [saved, ...told.map(({ userId, why }) => deliver(db, { userId, subject: channelId, about: { ...about, cause: { kind: why } } }))];
  }

  function announce(recorded: readonly Recorded[], issue: Issue, told: readonly Told[], actor: User): void {
    recorded.forEach((r) => live.broadcast(r));
    const users = activeUsers(db);
    for (const { userId, why } of told) {
      const user = users.find((u) => u.id === userId);
      const body = why === "named" && user ? withNames(db, lineNaming(issue.description, user)) : issue.title;
      notify([userId], notificationFor(why, issue, actor, excerpt(body)));
    }
  }

  return new Hono<AuthedEnv>()
    .post("/", async (c) => {
      const req = await parseBody(c, CreateIssueRequest);
      checkAssignee(req);
      const me = c.get("user");
      const { issue, told, recorded } = transaction(db, () => {
        const { n } = db.prepare("SELECT COALESCE(MAX(number), 0) + 1 AS n FROM issues").get() as { n: number };
        const channel = insertChannel(db, {
          name: `issue:${n}`,
          kind: "issue",
          watchers: issueWatchers({ creatorId: me.id, assigneeId: req.assigneeId }),
        });
        const now = Date.now();
        const issue: Issue = {
          ...req,
          labels: [...new Set(req.labels)],
          id: newId(),
          version: 1,
          number: n,
          creatorId: me.id,
          channelId: channel.id,
          createdAt: now,
          updatedAt: now,
        };
        db.prepare(
          `INSERT INTO issues (id, number, title, description, status, priority, assignee_id, labels,
             creator_id, channel_id, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          issue.id,
          issue.number,
          issue.title,
          issue.description,
          issue.status,
          issue.priority,
          issue.assigneeId,
          JSON.stringify(issue.labels),
          issue.creatorId,
          issue.channelId,
          issue.source && JSON.stringify(issue.source),
          issue.createdAt,
          issue.updatedAt,
        );
        const told = whoToTell(null, issue, activeUsers(db), me.id);
        return { issue, told, recorded: record("issue.created", issue, told, me) };
      });
      announce(recorded, issue, told, me);
      return c.json({ issue }, 201);
    })

    .patch("/:id", async (c) => {
      const patch = await parseBody(c, UpdateIssueRequest);
      checkAssignee(patch);
      const before = getIssue(db, c.req.param("id"));
      if (!before) throw new HttpError(404, "Issue not found");
      const issue: Issue = { ...before, ...patch, version: before.version + 1, updatedAt: Date.now() };
      const me = c.get("user");
      const told = whoToTell(before, issue, activeUsers(db), me.id);
      const recorded = transaction(db, () => {
        updateIssue(db, issue);
        setWatchers(db, issue.channelId, issueWatchers(issue));
        return record("issue.updated", issue, told, me);
      });
      announce(recorded, issue, told, me);
      return c.json({ issue });
    });
}
