/** Issues slice. Each issue has its own channel, so comments are chat messages. */
import {
  CreateIssueRequest,
  ISSUE_PREFIX,
  UpdateIssueRequest,
  type Issue,
  type IssuePatch,
  type User,
} from "@kaisha/protocol";
import { Hono } from "hono";
import { listUsers, type AuthedEnv } from "./auth";
import { insertChannel, setWatchers } from "./chat";
import { transaction, type Db } from "./db";
import { HttpError, parseBody } from "./http";
import { newId } from "./id";
import type { Notification, Notify } from "./push";
import { recordEvent, type Broadcaster } from "./sync";

// --- Pure rules ---

/** People notified about comments: whoever opened it and whoever is on it. */
export const issueWatchers = (issue: Pick<Issue, "creatorId" | "assigneeId">): readonly string[] => [
  ...new Set([issue.creatorId, ...(issue.assigneeId ? [issue.assigneeId] : [])]),
];

/** Tell the new assignee, unless they assigned it to themselves. */
export function assignmentNotice(
  before: string | null,
  issue: Issue,
  actor: User,
): { to: string; notification: Notification } | null {
  if (!issue.assigneeId || issue.assigneeId === before || issue.assigneeId === actor.id) return null;
  return {
    to: issue.assigneeId,
    notification: {
      title: `${actor.name} assigned you ${ISSUE_PREFIX}-${issue.number}`,
      body: issue.title,
      url: `/#/i/${issue.number}`,
      tag: issue.id,
    },
  };
}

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

// --- Routes ---

export function issueRoutes({ db, live, notify }: { db: Db; live: Broadcaster; notify: Notify }) {
  function checkAssignee({ assigneeId }: IssuePatch): void {
    if (assigneeId && !listUsers(db).some((u) => u.id === assigneeId)) throw new HttpError(400, "No such person");
  }

  function announceAssignment(before: string | null, issue: Issue, actor: User): void {
    const notice = assignmentNotice(before, issue, actor);
    if (notice) notify([notice.to], notice.notification);
  }

  return new Hono<AuthedEnv>()
    .post("/", async (c) => {
      const req = await parseBody(c, CreateIssueRequest);
      checkAssignee(req);
      const me = c.get("user");
      const { issue, recorded } = transaction(db, () => {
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
        return { issue, recorded: recordEvent(db, { type: "issue.created", issue }) };
      });
      live.broadcast(recorded);
      announceAssignment(null, issue, me);
      return c.json({ issue }, 201);
    })

    .patch("/:id", async (c) => {
      const patch = await parseBody(c, UpdateIssueRequest);
      checkAssignee(patch);
      const before = getIssue(db, c.req.param("id"));
      if (!before) throw new HttpError(404, "Issue not found");
      const issue: Issue = { ...before, ...patch, version: before.version + 1, updatedAt: Date.now() };
      const recorded = transaction(db, () => {
        updateIssue(db, issue);
        setWatchers(db, issue.channelId, issueWatchers(issue));
        return recordEvent(db, { type: "issue.updated", issue });
      });
      live.broadcast(recorded);
      announceAssignment(before.assigneeId, issue, c.get("user"));
      return c.json({ issue });
    });
}
