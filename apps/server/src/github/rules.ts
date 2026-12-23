/** Pure: what a push or a test result means for our issues. */
import { ISSUE_PREFIX, type CodeChange, type CodeRepo } from "@kaisha/protocol";
import { z } from "zod";

// --- What GitHub sends, as far as we use it ---

export const Push = z.object({
  /** "refs/heads/<branch>", or a tag. */
  ref: z.string(),
  after: z.string(),
  deleted: z.boolean(),
  pusher: z.object({ name: z.string() }),
  head_commit: z.object({ message: z.string() }).nullable(),
  commits: z.array(
    z.object({
      id: z.string(),
      message: z.string(),
      url: z.string(),
      /** False if it was already on another branch. */
      distinct: z.boolean(),
      author: z.object({ name: z.string(), username: z.string().optional() }),
    }),
  ),
  repository: z.object({
    full_name: z.string(),
    html_url: z.string(),
    default_branch: z.string(),
    /** In seconds. */
    pushed_at: z.number(),
  }),
});
export type Push = z.infer<typeof Push>;

export const CheckRun = z.object({ status: z.string(), conclusion: z.string().nullable() });
export type CheckRun = z.infer<typeof CheckRun>;

// --- Which issues ---

const NAMED = `(?<![a-z0-9])${ISSUE_PREFIX}-(\\d+)(?![0-9])`;
const numbers = (text: string, pattern: string): number[] => [...text.matchAll(new RegExp(pattern, "gi"))].map((m) => Number(m[1]));

export const issuesIn = (text: string): number[] => numbers(text, NAMED);
/** "Fixes KAI-7", in the ways GitHub accepts for its own issues. */
export const issuesFixedIn = (text: string): number[] => numbers(text, `\\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?):?\\s+${NAMED}`);

const unique = (list: readonly number[]): number[] => [...new Set(list)];
export const firstLine = (text: string): string => text.split("\n", 1)[0]!.slice(0, 200);

// --- What a push does ---

export type NewChange = Omit<CodeChange, "version">;
export type PushOutcome = Readonly<{
  changes: readonly NewChange[];
  /** Issues someone has begun working on. */
  started: readonly number[];
  finished: readonly number[];
}>;
const NOTHING: PushOutcome = { changes: [], started: [], finished: [] };

/** `known` is every change we have in this repository. */
export function afterPush(push: Push, known: readonly CodeChange[], isIssue: (n: number) => boolean): PushOutcome {
  const branch = /^refs\/heads\/(.+)$/s.exec(push.ref)?.[1];
  if (!branch) return NOTHING;
  const { full_name: repo, html_url, default_branch, pushed_at } = push.repository;
  const at = pushed_at * 1000;
  if (branch === default_branch) return push.deleted ? NOTHING : afterLanding(push, branch, at, known, isIssue);

  const id = `${repo}:${branch}`;
  const before = known.find((c) => c.id === id);
  if (before && before.at > at) return NOTHING; // delivered late
  if (push.deleted) return before?.state === "open" ? { ...NOTHING, changes: [{ ...before, state: "deleted", at }] } : NOTHING;

  if (before?.state === "open" && before.sha === push.after) return NOTHING; // we made this commit, and know about it

  const named = unique(issuesIn(branch)).filter(isIssue);
  // Not those that came along from another branch: they're about that one's issues.
  const inCommits = push.commits.filter((c) => c.distinct).flatMap((c) => issuesIn(c.message));
  const issues = unique([...named, ...(before?.state === "open" ? before.issues : []), ...inCommits.filter(isIssue)]);
  // Every branch counts where the team works. Elsewhere it takes an issue to tell us they do.
  if (!issues.length && !known.length) return NOTHING;
  const change: NewChange = {
    id,
    repo,
    branch,
    sha: push.after,
    title: firstLine(push.head_commit?.message ?? ""),
    url: `${html_url}/compare/${default_branch}...${branch.split("/").map(encodeURIComponent).join("/")}`,
    issues,
    state: "open",
    checks: "none",
    by: push.pusher.name,
    at,
    since: before?.state === "open" ? before.since : at,
    isLive: false,
    landing: null, // whoever asked hadn't seen this code
  };
  return { changes: [change], started: named.length ? named : issues, finished: [] };
}

function afterLanding(push: Push, branch: string, at: number, known: readonly CodeChange[], isIssue: (n: number) => boolean): PushOutcome {
  const { full_name: repo } = push.repository;
  const shas = new Set([push.after, ...push.commits.map((c) => c.id)]);
  const arrived = known.filter((c) => c.branch !== branch && shas.has(c.sha));
  // From here on, what counts is whether the main branch's tests pass with it.
  const landed = arrived
    .filter((c) => c.state !== "landed") // even if we heard first that the branch was deleted
    .map((c): NewChange => ({ ...c, state: "landed", sha: push.after, checks: "none", at }));
  const covered = new Set(arrived.flatMap((c) => c.issues));
  const direct = push.commits.flatMap((c): NewChange[] => {
    const id = `${repo}@${c.id}`;
    const issues = unique(issuesIn(c.message)).filter((n) => isIssue(n) && !covered.has(n));
    if (!issues.length || known.some((k) => k.id === id)) return [];
    const by = c.author.username ?? c.author.name;
    return [{ id, repo, branch, sha: push.after, title: firstLine(c.message), url: c.url, issues, state: "landed", checks: "none", by, at, since: at, isLive: false, landing: null }];
  });
  return { changes: [...landed, ...direct], started: [], finished: unique(push.commits.flatMap((c) => issuesFixedIn(c.message))).filter(isIssue) };
}

/** How a push leaves the main branch, or null if it isn't about that. */
export function mainAfter(push: Push): Omit<CodeRepo, "version" | "live"> | null {
  const { full_name: name, default_branch: branch, pushed_at } = push.repository;
  if (push.ref !== `refs/heads/${branch}` || push.deleted) return null;
  return { name, branch, sha: push.after, title: firstLine(push.head_commit?.message ?? ""), by: push.pusher.name, at: pushed_at * 1000, checks: "none" };
}

/**
 * Whether what landed is part of what's running. `history` is the live commit and those before it, newest first.
 * It only goes so far back, so what's older than all of it must be in there too.
 */
export function isInHistory(change: Pick<CodeChange, "sha" | "at">, history: readonly { sha: string; at: number }[]): boolean {
  return history.some((c) => c.sha === change.sha) || change.at < history[history.length - 1]!.at;
}

// --- What tests do ---

/** One failure is enough to say so, even while others are still running. */
export function resultOf(runs: readonly CheckRun[]): CodeChange["checks"] {
  if (runs.some((r) => ["failure", "timed_out", "startup_failure", "action_required"].includes(r.conclusion ?? ""))) return "failed";
  if (runs.some((r) => r.status !== "completed")) return "running";
  // Those that were canceled, or replaced by a newer run, say nothing.
  return runs.some((r) => r.conclusion === "success") ? "passed" : "none";
}

// --- Landing ---

export type Readiness = Readonly<{
  checks: CodeChange["checks"];
  /** Whether this repository has tests at all. If so, having no results yet means they haven't started. */
  hasTests: boolean;
  /** Commits it has that the main branch doesn't, and the other way around. */
  ahead: number;
  behind: number;
}>;

/** Only what was tested together with the latest main branch lands, so the main branch keeps working. */
export function nextStep({ checks, hasTests, ahead, behind }: Readiness): "nothing-to-land" | "failed" | "update" | "wait" | "merge" {
  if (ahead === 0) return "nothing-to-land";
  if (checks === "failed") return "failed";
  if (behind > 0) return "update";
  if (checks === "running" || (checks === "none" && hasTests)) return "wait";
  return "merge";
}

/** Finishes the issues the branch is named for. Holds nothing that isn't in the repository already, as it may be public. */
export function landingMessage(change: Pick<CodeChange, "branch" | "title" | "issues">): string {
  const fixes = unique(issuesIn(change.branch)).filter((n) => change.issues.includes(n));
  return [`Land ${change.branch}: ${change.title}`, fixes.map((n) => `Fixes ${ISSUE_PREFIX}-${n}`).join("\n")].filter(Boolean).join("\n\n");
}
