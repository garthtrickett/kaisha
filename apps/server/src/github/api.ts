/** The impure edge: GitHub's API, as the app that people made for this Kaisha. */
import { createSign } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db";
import { CheckRun, firstLine } from "./rules";

const API = "https://api.github.com";
const SETTING = "github_app";

export const App = z.object({
  client_id: z.string(),
  name: z.string(),
  html_url: z.string(),
  /** Signs our requests. */
  pem: z.string(),
  webhook_secret: z.string(),
});
export type App = z.infer<typeof App>;

export function getApp(db: Db): App | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(SETTING) as { value: string } | undefined;
  return row ? App.parse(JSON.parse(row.value)) : null;
}

export function saveApp(db: Db, app: App): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(SETTING, JSON.stringify(app));
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const Delivery = z.object({ id: z.union([z.number(), z.string()]), guid: z.string(), event: z.string(), status_code: z.number() });
export type Delivery = z.infer<typeof Delivery>;

const Commit = z.object({
  sha: z.string(),
  commit: z.object({ message: z.string(), author: z.object({ name: z.string() }), committer: z.object({ date: z.string() }) }),
  author: z.object({ login: z.string() }).nullable(),
});
const toCommit = ({ sha, commit, author }: z.infer<typeof Commit>) => ({
  sha,
  title: firstLine(commit.message),
  by: author?.login ?? commit.author.name,
  at: Date.parse(commit.committer.date),
});

function appToken({ client_id, pem }: App, now: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // A minute back, in case our clocks differ.
  const claims = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 540, iss: client_id })}`;
  return `${claims}.${createSign("RSA-SHA256").update(claims).sign(pem, "base64url")}`;
}

/** Whole numbers too large to be exact, like the ids of deliveries, stay text. */
function parseExactly(text: string): unknown {
  const keep = (_: string, value: unknown, context?: { source?: string }) =>
    Number.isInteger(value) && !Number.isSafeInteger(value) ? context?.source : value;
  return JSON.parse(text, keep);
}

export function createGitHub(fetchImpl: typeof fetch) {
  async function call<T extends z.ZodType>(path: string, schema: T, token: string | null, method = "GET", body?: unknown): Promise<z.infer<T>> {
    const res = await fetchImpl(API + path, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "kaisha",
        "x-github-api-version": "2022-11-28",
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000), // GitHub itself waits ten seconds for us
    });
    const text = await res.text();
    if (!res.ok) throw new GitHubError(res.status, `GitHub: ${method} ${path} gave ${res.status}`);
    return schema.parse(text ? parseExactly(text) : null);
  }

  const tokens = new Map<number, { token: string; until: number }>();
  async function installationToken(app: App, installationId: number): Promise<string> {
    const known = tokens.get(installationId);
    if (known && known.until > Date.now()) return known.token;
    const path = `/app/installations/${installationId}/access_tokens`;
    const made = await call(path, z.object({ token: z.string(), expires_at: z.string() }), appToken(app, Date.now()), "POST");
    tokens.set(installationId, { token: made.token, until: Date.parse(made.expires_at) - 5 * 60_000 });
    return made.token;
  }

  return {
    /** Trades the code GitHub sends someone back with for the app they just made. Works once. */
    finishApp: (code: string) => call(`/app-manifests/${encodeURIComponent(code)}/conversions`, App, null, "POST"),

    async repos(app: App): Promise<{ name: string; private: boolean }[]> {
      const Repos = z.object({ repositories: z.array(z.object({ full_name: z.string(), private: z.boolean() })) });
      const installations = await call("/app/installations?per_page=100", z.array(z.object({ id: z.number() })), appToken(app, Date.now()));
      const lists = await Promise.all(
        installations.map(async ({ id }) => call("/installation/repositories?per_page=100", Repos, await installationToken(app, id))),
      );
      return lists.flatMap((l) => l.repositories.map((r) => ({ name: r.full_name, private: r.private })));
    },

    /** One repository, as the app installed there. */
    async repo(app: App, name: string) {
      const { id } = await call(`/repos/${name}/installation`, z.object({ id: z.number() }), appToken(app, Date.now()));
      const token = await installationToken(app, id);
      const at = <T extends z.ZodType>(path: string, schema: T, method?: string, body?: unknown) => call(`/repos/${name}${path}`, schema, token, method, body);
      const inPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");
      return {
        mainBranch: async () => (await at("", z.object({ default_branch: z.string() }))).default_branch,
        /** A branch's or commit's own details. */
        commit: async (ref: string) => toCommit(await at(`/commits/${inPath(ref)}`, Commit)),
        /** A commit and those before it, newest first. */
        history: async (ref: string) => (await at(`/commits?per_page=100&sha=${encodeURIComponent(ref)}`, z.array(Commit))).map(toCommit),
        /** `ref` is a commit, or "heads/<branch>". */
        checkRuns: async (ref: string) => (await at(`/commits/${inPath(ref)}/check-runs?per_page=100`, z.object({ check_runs: z.array(CheckRun) }))).check_runs,
        head: async (branch: string) => (await at(`/git/ref/heads/${inPath(branch)}`, z.object({ object: z.object({ sha: z.string() }) }))).object.sha,
        compare: (base: string, sha: string) => at(`/compare/${inPath(base)}...${sha}`, z.object({ ahead_by: z.number(), behind_by: z.number() })),
        /** Merges `head` into the branch `base`. Null if they conflict. */
        merge: async (base: string, head: string, commit_message: string): Promise<string | null> => {
          try {
            return (await at("/merges", z.object({ sha: z.string() }), "POST", { base, head, commit_message })).sha;
          } catch (err) {
            if (err instanceof GitHubError && err.status === 409) return null;
            throw err;
          }
        },
        deleteBranch: (branch: string) => at(`/git/refs/heads/${inPath(branch)}`, z.unknown(), "DELETE"),
      };
    },

    deliveries: (app: App) => call("/app/hook/deliveries?per_page=100", z.array(Delivery), appToken(app, Date.now())),
    redeliver: (app: App, id: Delivery["id"]) => call(`/app/hook/deliveries/${id}/attempts`, z.unknown(), appToken(app, Date.now()), "POST"),
  };
}
export type GitHub = ReturnType<typeof createGitHub>;
