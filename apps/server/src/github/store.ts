/** Code changes in the database, and what they set off. */
import { ISSUE_PREFIX, type CodeChange } from "@kaisha/protocol";
import { getUser } from "../auth";
import { transaction, type Db } from "../db";
import { deliver, finishForAll } from "../inbox";
import { issueByNumber, issueWatchers, setIssueStatus } from "../issues";
import type { Notification } from "../push";
import { recordEvent, type Recorded } from "../sync";
import { afterPush, type NewChange, type Push } from "./rules";

type Row = Omit<CodeChange, "issues" | "by" | "landing"> & { issues: string; pushed_by: string; landing: string | null };
const toChange = ({ pushed_by, issues, landing, ...r }: Row): CodeChange => ({
  ...r,
  issues: JSON.parse(issues) as number[],
  by: pushed_by,
  landing: landing ? (JSON.parse(landing) as CodeChange["landing"]) : null,
});

export const listCode = (db: Db): CodeChange[] => (db.prepare("SELECT * FROM code_changes ORDER BY at").all() as Row[]).map(toChange);

const codeIn = (db: Db, repo: string): CodeChange[] =>
  (db.prepare("SELECT * FROM code_changes WHERE repo = ?").all(repo) as Row[]).map(toChange);

export const codeAt = (db: Db, repo: string, sha: string): CodeChange[] => codeIn(db, repo).filter((c) => c.sha === sha && c.state !== "deleted");

export function getChange(db: Db, id: string): CodeChange | null {
  const row = db.prepare("SELECT * FROM code_changes WHERE id = ?").get(id) as Row | undefined;
  return row ? toChange(row) : null;
}

/** Call inside a transaction, then broadcast the result after commit. */
export function saveChange(db: Db, c: NewChange): Recorded {
  const { version } = db
    .prepare(
      `INSERT INTO code_changes (id, version, repo, branch, sha, title, url, issues, state, checks, pushed_by, at, landing)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET version = version + 1, sha = excluded.sha, title = excluded.title, url = excluded.url,
         issues = excluded.issues, state = excluded.state, checks = excluded.checks, pushed_by = excluded.pushed_by, at = excluded.at,
         landing = excluded.landing
       RETURNING version`,
    )
    .get(c.id, c.repo, c.branch, c.sha, c.title, c.url, JSON.stringify(c.issues), c.state, c.checks, c.by, c.at, c.landing && JSON.stringify(c.landing)) as { version: number };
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
      ...changes.map((c) => saveChange(db, c)),
      ...changes.filter((c) => c.state === "deleted").flatMap((c) => finishForAll(db, subjectOf(c))),
      ...move(started, ["backlog", "todo"], "in_progress"),
      ...move(finished, ["backlog", "todo", "in_progress"], "done"),
    ];
  });
}

export type Told = Readonly<{ to: readonly string[]; notification: Notification }>;
export type Effects = Readonly<{ recorded: readonly Recorded[]; told: readonly Told[] }>;

/**
 * Tells whoever opened the issue, is on it or wanted this to land. An agent may not be looking, so
 * its person counts too. One item each, about the first issue. Call inside a transaction.
 */
export function tellStuck(db: Db, change: CodeChange, problem: "tests" | "conflict"): Effects {
  const issue = change.issues.map((n) => issueByNumber(db, n)).find((i) => i !== null);
  if (!issue) return { recorded: [], told: [] };
  const ids = [...issueWatchers(issue), ...(change.landing ? [change.landing.by] : [])];
  const to = [...new Set(ids.flatMap((id) => [id, getUser(db, id)?.agentOf ?? id]))].filter((id) => getUser(db, id)?.removed === false);
  const url = problem === "tests" ? `https://github.com/${change.repo}/commit/${change.sha}/checks` : change.url;
  const cause = { kind: "checks" as const, problem, issueNumber: issue.number, repo: change.repo, branch: change.branch, url };
  const notification: Notification = {
    title: problem === "tests" ? `Tests failed on ${change.branch}` : `${change.branch} conflicts with the main branch`,
    body: `${ISSUE_PREFIX}-${issue.number} ${issue.title}`,
    url: `/#/i/${issue.number}`,
    tag: subjectOf(change),
  };
  return { recorded: to.map((userId) => deliver(db, { userId, subject: subjectOf(change), about: { cause } })), told: [{ to, notification }] };
}

export function takeChecks(db: Db, change: CodeChange, checks: CodeChange["checks"]): Effects {
  if (change.checks === checks) return { recorded: [], told: [] };
  return transaction(db, () => {
    // What failed doesn't land, even if it passes when run again: someone should look first.
    const recorded = [saveChange(db, { ...change, checks, landing: checks === "failed" && change.state === "open" ? null : change.landing })];
    if (checks === "passed") return { recorded: [...recorded, ...finishForAll(db, subjectOf(change))], told: [] };
    if (checks !== "failed") return { recorded, told: [] };
    const stuck = tellStuck(db, change, "tests");
    return { recorded: [...recorded, ...stuck.recorded], told: stuck.told };
  });
}
