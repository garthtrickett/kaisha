/** The impure edge: GitHub's API, as the app that people made for this Kaisha. */
import { createSign } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db";
import { CheckRun } from "./rules";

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

const Delivery = z.object({ id: z.number(), guid: z.string(), event: z.string(), status_code: z.number(), delivered_at: z.string() });
export type Delivery = z.infer<typeof Delivery>;

function appToken({ client_id, pem }: App, now: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // A minute back, in case our clocks differ.
  const claims = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 540, iss: client_id })}`;
  return `${claims}.${createSign("RSA-SHA256").update(claims).sign(pem, "base64url")}`;
}

export function createGitHub(fetchImpl: typeof fetch) {
  async function call<T extends z.ZodType>(path: string, schema: T, token: string | null, method = "GET"): Promise<z.infer<T>> {
    const res = await fetchImpl(API + path, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "kaisha",
        "x-github-api-version": "2022-11-28",
        ...(token && { authorization: `Bearer ${token}` }),
      },
      signal: AbortSignal.timeout(8000), // GitHub itself waits ten seconds for us
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new GitHubError(res.status, `GitHub: ${method} ${path} gave ${res.status}`);
    return schema.parse(data);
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

    async checkRuns(app: App, installationId: number, repo: string, sha: string): Promise<CheckRun[]> {
      const path = `/repos/${repo}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`;
      return (await call(path, z.object({ check_runs: z.array(CheckRun) }), await installationToken(app, installationId))).check_runs;
    },

    deliveries: (app: App) => call("/app/hook/deliveries?per_page=100", z.array(Delivery), appToken(app, Date.now())),
    redeliver: (app: App, id: number) => call(`/app/hook/deliveries/${id}/attempts`, z.unknown(), appToken(app, Date.now()), "POST"),
  };
}
export type GitHub = ReturnType<typeof createGitHub>;
