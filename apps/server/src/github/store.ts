/** Code changes in the database, and what they set off. */
import { ISSUE_PREFIX, type CodeChange, type CodeRepo } from "@kaisha/protocol";
import { activeUsers, getUser } from "../auth";
import { transaction, type Db } from "../db";
import { deliver, finishForAll } from "../inbox";
import { issueByNumber, issueWatchers, setIssueStatus } from "../issues";
import type { Notification } from "../push";
import { recordEvent, type Recorded } from "../sync";
import { afterPush, mainAfter, type NewChange, type Push } from "./rules";

type Row = Omit<CodeChange, "issues" | "by" | "landing" | "isLive"> & { issues: string; pushed_by: string; landing: string | null; is_live: number };
const toChange = ({ pushed_by, issues, landing, is_live, ...r }: Row): CodeChange => ({
  ...r,
  issues: JSON.parse(issues) as number[],
  by: pushed_by,
  isLive: is_live === 1,
  landing: landing ? (JSON.parse(landing) as CodeChange["landing"]) : null,
});

/** What's still worth showing: anything for an issue, and whatever is open or has yet to go live. */
export const listCode = (db: Db): CodeChange[] =>
  (
    db
      .prepare(
        `SELECT * FROM code_changes WHERE issues != '[]' OR state = 'open'
           OR (state = 'landed' AND NOT is_live AND repo IN (SELECT name FROM code_repos WHERE live_sha IS NOT NULL)) ORDER BY at`,
      )
      .all() as Row[]
  ).map(toChange);

const codeIn = (db: Db, repo: string): CodeChange[] =>
  (db.prepare("SELECT * FROM code_changes WHERE repo = ?").all(repo) as Row[]).map(toChange);

export const landedIn = (db: Db, repo: string): CodeChange[] => codeIn(db, repo).filter((c) => c.state === "landed");

export const codeAt = (db: Db, repo: string, sha: string): CodeChange[] => codeIn(db, repo).filter((c) => c.sha === sha && c.state !== "deleted");

export function getChange(db: Db, id: string): CodeChange | null {
  const row = db.prepare("SELECT * FROM code_changes WHERE id = ?").get(id) as Row | undefined;
  return row ? toChange(row) : null;
}

/** Call inside a transaction, then broadcast the result after commit. */
export function saveChange(db: Db, c: NewChange): Recorded {
  const { version } = db
    .prepare(
      `INSERT INTO code_changes (id, version, repo, branch, sha, title, url, issues, state, checks, pushed_by, at, since, is_live, landing)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET version = version + 1, sha = excluded.sha, title = excluded.title, url = excluded.url,
         issues = excluded.issues, state = excluded.state, checks = excluded.checks, pushed_by = excluded.pushed_by, at = excluded.at,
         since = excluded.since, is_live = excluded.is_live, landing = excluded.landing
       RETURNING version`,
    )
    .get(c.id, c.repo, c.branch, c.sha, c.title, c.url, JSON.stringify(c.issues), c.state, c.checks, c.by, c.at, c.since, c.isLive ? 1 : 0, c.landing && JSON.stringify(c.landing)) as { version: number };
  return recordEvent(db, { type: "code.saved", change: { ...c, version } });
}

type RepoRow = Omit<CodeRepo, "by" | "live"> & { pushed_by: string; live_sha: string | null; live_at: number | null };
const toRepo = ({ pushed_by, live_sha, live_at, ...r }: RepoRow): CodeRepo => ({ ...r, by: pushed_by, live: live_sha ? { sha: live_sha, at: live_at! } : null });

export const listRepos = (db: Db): CodeRepo[] => (db.prepare("SELECT * FROM code_repos ORDER BY name").all() as RepoRow[]).map(toRepo);

export const getRepo = (db: Db, name: string): CodeRepo | null => listRepos(db).find((r) => r.name === name) ?? null;

/** Repositories that have had code for an issue, but whose main branch we know nothing of yet. */
export const unknownRepos = (db: Db): string[] =>
  (db.prepare("SELECT DISTINCT repo FROM code_changes WHERE repo NOT IN (SELECT name FROM code_repos)").all() as { repo: string }[]).map((r) => r.repo);

/** Call inside a transaction, then broadcast the result after commit. */
export function saveRepo(db: Db, r: Omit<CodeRepo, "version">): Recorded {
  const { version } = db
    .prepare(
      `INSERT INTO code_repos (name, version, branch, sha, title, pushed_by, at, checks, live_sha, live_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET version = version + 1, branch = excluded.branch, sha = excluded.sha, title = excluded.title,
         pushed_by = excluded.pushed_by, at = excluded.at, checks = excluded.checks,
         live_sha = excluded.live_sha, live_at = excluded.live_at
       RETURNING version`,
    )
    .get(r.name, r.branch, r.sha, r.title, r.by, r.at, r.checks, r.live?.sha ?? null, r.live?.at ?? null) as { version: number };
  return recordEvent(db, { type: "repo.saved", repo: { ...r, version } });
}

const subjectOf = (c: Pick<CodeChange, "id">) => `code:${c.id}`;
const mainSubject = (repo: string) => `main:${repo}`;

export function takePush(db: Db, push: Push): readonly Recorded[] {
  return transaction(db, () => {
    const known = codeIn(db, push.repository.full_name);
    const { changes, started, finished } = afterPush(push, known, (n) => issueByNumber(db, n) !== null);
    const move = (numbers: readonly number[], from: readonly string[], to: "in_progress" | "done") =>
      numbers.flatMap((n) => {
        const issue = issueByNumber(db, n)!;
        return from.includes(issue.status) ? [setIssueStatus(db, issue, to)] : [];
      });
    const main = mainAfter(push);
    const isOurs = known.length > 0 || changes.length > 0;
    const before = getRepo(db, push.repository.full_name);
    const isNews = main && isOurs && main.at >= (before?.at ?? 0) && main.sha !== before?.sha;
    return [
      ...(isNews ? [saveRepo(db, { ...main, live: before?.live ?? null })] : []),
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
 * its person counts too. One item each, about the first issue if there is one. Call inside a transaction.
 */
export function tellStuck(db: Db, change: CodeChange, problem: "tests" | "conflict"): Effects {
  const issue = change.issues.map((n) => issueByNumber(db, n)).find((i) => i !== null) ?? null;
  const ids = [...(issue ? issueWatchers(issue) : []), ...(change.landing ? [change.landing.by] : [])];
  const to = [...new Set(ids.flatMap((id) => [id, getUser(db, id)?.agentOf ?? id]))].filter((id) => getUser(db, id)?.removed === false);
  const url = problem === "tests" ? `https://github.com/${change.repo}/commit/${change.sha}/checks` : change.url;
  const cause = { kind: "checks" as const, problem, issueNumber: issue && issue.number, repo: change.repo, branch: change.branch, url };
  const notification: Notification = {
    title: problem === "tests" ? `Tests failed on ${change.branch}` : `${change.branch} conflicts with the main branch`,
    body: issue ? `${ISSUE_PREFIX}-${issue.number} ${issue.title}` : change.title,
    url: issue ? `/#/i/${issue.number}` : "/#/code",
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
    // Once landed it's the main branch that's broken, which everyone hears about.
    if (checks !== "failed" || change.state === "landed") return { recorded, told: [] };
    const stuck = tellStuck(db, change, "tests");
    return { recorded: [...recorded, ...stuck.recorded], told: stuck.told };
  });
}

/** Everyone hears that a main branch broke: until it's fixed nobody can land. So do the agents whose code just did. */
export function takeMainChecks(db: Db, repo: CodeRepo, checks: CodeRepo["checks"]): Effects {
  if (repo.checks === checks) return { recorded: [], told: [] };
  return transaction(db, () => {
    const recorded = [saveRepo(db, { ...repo, checks })];
    if (checks === "passed") return { recorded: [...recorded, ...finishForAll(db, mainSubject(repo.name))], told: [] };
    if (checks !== "failed") return { recorded, told: [] };
    const landers = codeAt(db, repo.name, repo.sha).flatMap((c) => (c.landing ? [c.landing.by] : []));
    const to = activeUsers(db).filter((u) => u.agentOf === null || landers.includes(u.id)).map((u) => u.id);
    const cause = { kind: "main" as const, repo: repo.name, title: repo.title, by: repo.by, url: `https://github.com/${repo.name}/commit/${repo.sha}/checks` };
    const notification: Notification = { title: `${repo.branch} is broken in ${repo.name}`, body: `${repo.title} · ${repo.by}`, url: "/#/code", tag: mainSubject(repo.name) };
    return { recorded: [...recorded, ...to.map((userId) => deliver(db, { userId, subject: mainSubject(repo.name), about: { cause } }))], told: [{ to, notification }] };
  });
}
