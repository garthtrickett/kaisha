/** Code changes in the database, and what they set off. */
import { ISSUE_PREFIX, type CodeChange } from "@kaisha/protocol";
import { getUser } from "../auth";
import { transaction, type Db } from "../db";
import { deliver, finishForAll } from "../inbox";
import { issueByNumber, issueWatchers, setIssueStatus } from "../issues";
import type { Notification } from "../push";
import { recordEvent, type Recorded } from "../sync";
import { afterPush, type NewChange, type Push } from "./rules";

type Row = Omit<CodeChange, "issues" | "by"> & { issues: string; pushed_by: string };
const toChange = ({ pushed_by, issues, ...r }: Row): CodeChange => ({ ...r, issues: JSON.parse(issues) as number[], by: pushed_by });

export const listCode = (db: Db): CodeChange[] => (db.prepare("SELECT * FROM code_changes ORDER BY at").all() as Row[]).map(toChange);

const codeIn = (db: Db, repo: string): CodeChange[] =>
  (db.prepare("SELECT * FROM code_changes WHERE repo = ?").all(repo) as Row[]).map(toChange);

export const codeAt = (db: Db, repo: string, sha: string): CodeChange[] => codeIn(db, repo).filter((c) => c.sha === sha && c.state !== "deleted");

function save(db: Db, c: NewChange): Recorded {
  const { version } = db
    .prepare(
      `INSERT INTO code_changes (id, version, repo, branch, sha, title, url, issues, state, checks, pushed_by, at)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET version = version + 1, sha = excluded.sha, title = excluded.title, url = excluded.url,
         issues = excluded.issues, state = excluded.state, checks = excluded.checks, pushed_by = excluded.pushed_by, at = excluded.at
       RETURNING version`,
    )
    .get(c.id, c.repo, c.branch, c.sha, c.title, c.url, JSON.stringify(c.issues), c.state, c.checks, c.by, c.at) as { version: number };
  return recordEvent(db, { type: "code.saved", change: { ...c, version } });
}

const subjectOf = (c: Pick<CodeChange, "id">) => `code:${c.id}`;

export function takePush(db: Db, push: Push): readonly Recorded[] {
  return transaction(db, () => {
    const known = codeIn(db, push.repository.full_name);
    const { changes, started, finished } = afterPush(push, known, (n) => issueByNumber(db, n) !== null);
    const move = (numbers: readonly number[], from: readonly string[], to: "in_progress" | "done") =>
      numbers.flatMap((n) => {
        const issue = issueByNumber(db, n)!;
        return from.includes(issue.status) ? [setIssueStatus(db, issue, to)] : [];
      });
    return [
      ...changes.map((c) => save(db, c)),
      ...changes.filter((c) => c.state === "deleted").flatMap((c) => finishForAll(db, subjectOf(c))),
      ...move(started, ["backlog", "todo"], "in_progress"),
      ...move(finished, ["backlog", "todo", "in_progress"], "done"),
    ];
  });
}

/** Whoever opened an issue or is on it. An agent may not be looking, so its person counts too. */
function whoToTell(db: Db, issue: { creatorId: string; assigneeId: string | null }): string[] {
  const ids = issueWatchers(issue).flatMap((id) => [id, getUser(db, id)?.agentOf ?? id]);
  return [...new Set(ids)].filter((id) => getUser(db, id)?.removed === false);
}

export type Told = Readonly<{ to: readonly string[]; notification: Notification }>;

export function takeChecks(db: Db, change: CodeChange, checks: CodeChange["checks"]): { recorded: readonly Recorded[]; told: readonly Told[] } {
  if (change.checks === checks) return { recorded: [], told: [] };
  return transaction(db, () => {
    const recorded = [save(db, { ...change, checks })];
    if (checks === "passed") return { recorded: [...recorded, ...finishForAll(db, subjectOf(change))], told: [] };
    // One item each, about the first issue: it's the same failure for all of them.
    const issue = change.issues.map((n) => issueByNumber(db, n)).find((i) => i !== null);
    if (checks !== "failed" || !issue) return { recorded, told: [] };
    const to = whoToTell(db, issue);
    const cause = { kind: "checks" as const, issueNumber: issue.number, repo: change.repo, branch: change.branch, url: `https://github.com/${change.repo}/commit/${change.sha}/checks` };
    const notification: Notification = {
      title: `Tests failed on ${change.branch}`,
      body: `${ISSUE_PREFIX}-${issue.number} ${issue.title}`,
      url: `/#/i/${issue.number}`,
      tag: subjectOf(change),
    };
    return { recorded: [...recorded, ...to.map((userId) => deliver(db, { userId, subject: subjectOf(change), about: { cause } }))], told: [{ to, notification }] };
  });
}
