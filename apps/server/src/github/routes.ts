/**
 * GitHub slice: shows code on the issues it's for. People connect it by making
 * a GitHub App of their own, which tells us about pushes and tests. Code stays
 * on GitHub; we keep only which branch or commit belongs to which issue.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { GitHubSetup, GitHubStatus } from "@kaisha/protocol";
import { Hono } from "hono";
import { z } from "zod";
import type { AuthedEnv } from "../auth";
import type { Db } from "../db";
import { HttpError } from "../http";
import { newToken } from "../id";
import type { Notify } from "../push";
import type { Broadcaster } from "../sync";
import { getApp, GitHubError, saveApp, type Delivery, type GitHub } from "./api";
import { Push, resultOf } from "./rules";
import { codeAt, takeChecks, takePush } from "./store";

export interface GitHubDeps {
  db: Db;
  live: Broadcaster;
  notify: Notify;
  appUrl: string;
  github: GitHub;
}

const SETUP_MS = 60 * 60_000; // GitHub's own limit
const EVENTS = ["push", "check_run"];

const CheckRunEvent = z.object({
  check_run: z.object({ head_sha: z.string() }),
  repository: z.object({ full_name: z.string() }),
  installation: z.object({ id: z.number() }),
});

const manifest = (appUrl: string) => ({
  name: `Kaisha ${new URL(appUrl).hostname}`.slice(0, 34),
  url: appUrl,
  hook_attributes: { url: `${appUrl}/api/github/webhook` },
  redirect_url: `${appUrl}/api/github/created`,
  setup_url: appUrl,
  // Only for its owner's repositories. Otherwise anyone's could change our issues.
  public: false,
  // Writing is for landing branches.
  default_permissions: { contents: "write", checks: "read", metadata: "read" },
  default_events: EVENTS,
});

function isSigned(secret: string, body: string, signature: string | undefined): boolean {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(signature ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function githubRoutes({ db, live, notify, appUrl, github }: GitHubDeps) {
  /** Who has gone to GitHub to make the app. Only they know this, so it's proof enough when they're sent back. */
  const setups = new Map<string, number>();

  async function takeCheckRun(event: z.infer<typeof CheckRunEvent>): Promise<void> {
    const { full_name: repo } = event.repository;
    const { head_sha: sha } = event.check_run;
    const app = getApp(db);
    if (!app || !codeAt(db, repo, sha).length) return;
    // The event is about one of possibly many, and may arrive out of order. GitHub knows how they all are.
    const result = resultOf(await github.checkRuns(app, event.installation.id, repo, sha));
    for (const change of codeAt(db, repo, sha)) {
      const { recorded, told } = takeChecks(db, change, result);
      recorded.forEach((r) => live.broadcast(r));
      told.forEach((t) => notify(t.to, t.notification));
    }
  }
  /** One at a time, so an older answer never replaces a newer one. */
  let checking: Promise<void> = Promise.resolve();

  /** What GitHub, and people it sends back, call. None of it is behind our sign-in. */
  const open = new Hono()
    .post("/webhook", async (c) => {
      const app = getApp(db);
      const body = await c.req.text();
      if (!app || !isSigned(app.webhook_secret, body, c.req.header("x-hub-signature-256"))) throw new HttpError(401, "Wrong signature");
      const event = c.req.header("x-github-event");
      if (event === "push") takePush(db, Push.parse(JSON.parse(body))).forEach((r) => live.broadcast(r));
      if (event === "check_run") {
        const parsed = CheckRunEvent.parse(JSON.parse(body));
        const turn = checking.then(() => takeCheckRun(parsed));
        checking = turn.catch(() => {});
        await turn; // a failure tells GitHub it wasn't delivered, and we ask for it again later
      }
      return c.json({ ok: true });
    })

    .get("/created", async (c) => {
      const state = c.req.query("state") ?? "";
      const started = setups.get(state);
      setups.delete(state);
      if (!started || started < Date.now() - SETUP_MS) return c.text("This link has expired. Start again from Kaisha's settings.", 401);
      const app = await github.finishApp(c.req.query("code") ?? "").catch((err: unknown) => console.error("Could not finish the GitHub app:", err));
      if (!app) return c.text("GitHub didn't confirm the app. Start again from Kaisha's settings.", 502);
      saveApp(db, app);
      return c.redirect(`${app.html_url}/installations/new`);
    });

  const team = new Hono<AuthedEnv>()
    .get("/", async (c) => {
      const app = getApp(db);
      const none: GitHubStatus = { app: null, repos: [] };
      if (!app) return c.json(none);
      try {
        const repos = await github.repos(app);
        return c.json<GitHubStatus>({ app: { name: app.name, url: app.html_url, installUrl: `${app.html_url}/installations/new` }, repos });
      } catch (err) {
        console.error(err);
        // Someone deleted the app on GitHub, so it has to be made again.
        if (err instanceof GitHubError && [401, 404].includes(err.status)) return c.json(none);
        throw new HttpError(502, "GitHub can't be reached. Try again in a minute.");
      }
    })

    .post("/connect", (c) => {
      if (c.get("user").agentOf) throw new HttpError(403, "Only people can connect GitHub, in Kaisha's settings");
      const state = newToken();
      setups.set(state, Date.now());
      return c.json<GitHubSetup>({ action: `https://github.com/settings/apps/new?state=${state}`, manifest: JSON.stringify(manifest(appUrl)) });
    });

  return { open, team };
}

/** Which deliveries never arrived. Pure. After a few tries it's our fault, and trying again won't help. */
export function missed(deliveries: readonly Delivery[]): number[] {
  const ours = deliveries.filter((d) => EVENTS.includes(d.event));
  return [...new Set(ours.map((d) => d.guid))]
    .map((guid) => ours.filter((d) => d.guid === guid))
    .filter((tries) => tries.length < 4 && !tries.some((t) => t.status_code >= 200 && t.status_code < 300))
    .map((tries) => tries[0]!.id)
    .reverse(); // oldest first
}

/** GitHub tries once, so whatever happened while we were down has to be asked for. */
export async function catchUp({ db, github }: Pick<GitHubDeps, "db" | "github">): Promise<void> {
  const app = getApp(db);
  if (!app) return;
  for (const id of missed(await github.deliveries(app))) await github.redeliver(app, id);
}
