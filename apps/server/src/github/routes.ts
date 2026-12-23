/**
 * GitHub slice: shows code on the issues it's for. People connect it by making
 * a GitHub App of their own, which tells us about pushes and tests. Code stays
 * on GitHub; we keep only which branch or commit belongs to which issue.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { LandRequest, LiveRequest, type GitHubSetup, type GitHubStatus } from "@kaisha/protocol";
import { Hono } from "hono";
import { z } from "zod";
import type { AuthedEnv } from "../auth";
import { transaction, type Db } from "../db";
import { HttpError, parseBody } from "../http";
import { newToken } from "../id";
import type { Notify } from "../push";
import type { Broadcaster } from "../sync";
import { getApp, GitHubError, saveApp, type App, type Delivery, type GitHub } from "./api";
import { advance } from "./land";
import { isInHistory, Push, resultOf } from "./rules";
import { codeAt, getChange, getRepo, landedIn, saveChange, saveRepo, takeChecks, takeMainChecks, takePush, unknownRepos, type Effects } from "./store";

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

  const apply = ({ recorded, told }: Effects) => {
    recorded.forEach((r) => live.broadcast(r));
    told.forEach((t) => notify(t.to, t.notification));
  };
  /** One thing at a time, so an older answer never replaces a newer one and only one branch lands at once. */
  let last: Promise<unknown> = Promise.resolve();
  function inTurn<T>(work: () => T | Promise<T>): Promise<T> {
    const turn = last.then(work);
    last = turn.catch(() => {});
    return turn;
  }

  async function takeCheckRun(event: z.infer<typeof CheckRunEvent>): Promise<void> {
    const { full_name: repo } = event.repository;
    const { head_sha: sha } = event.check_run;
    const app = getApp(db);
    const isMain = () => getRepo(db, repo)?.sha === sha;
    if (!app || (!codeAt(db, repo, sha).length && !isMain())) return;
    // The event is about one of possibly many, and may arrive out of order. GitHub knows how they all are.
    const result = resultOf(await (await github.repo(app, repo)).checkRuns(sha));
    if (isMain()) apply(takeMainChecks(db, getRepo(db, repo)!, result));
    for (const change of codeAt(db, repo, sha)) {
      apply(takeChecks(db, change, result));
      if (result === "passed" && change.landing && change.state === "open") await advance({ db, github, apply }, app, change.id);
    }
  }

  /** What GitHub, and people it sends back, call. None of it is behind our sign-in. */
  const open = new Hono()
    .post("/webhook", async (c) => {
      const app = getApp(db);
      const body = await c.req.text();
      if (!app || !isSigned(app.webhook_secret, body, c.req.header("x-hub-signature-256"))) throw new HttpError(401, "Wrong signature");
      const event = c.req.header("x-github-event");
      // A failure tells GitHub it wasn't delivered, and we ask for it again later.
      if (event === "push") {
        const push = Push.parse(JSON.parse(body));
        await inTurn(() => apply({ recorded: takePush(db, push), told: [] }));
        void meetRepos({ db, live, github }).catch((err: unknown) => console.error("Could not look at a main branch:", err));
      }
      if (event === "check_run") {
        const run = CheckRunEvent.parse(JSON.parse(body));
        await inTurn(() => takeCheckRun(run));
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

    .post("/land", async (c) => {
      const { id, landing } = await parseBody(c, LandRequest);
      const app = getApp(db);
      if (!app) throw new HttpError(409, "GitHub isn't connected. A person can do that in Kaisha's settings.");
      return inTurn(async () => {
        const change = getChange(db, id);
        if (!change) throw new HttpError(404, "Branch not found");
        if (change.state === "landed" && landing) return c.json({ change });
        if (change.state !== "open") throw new HttpError(409, `${change.branch} is ${change.state} already`);
        const wanted = landing ? (change.landing ?? { by: c.get("user").id, at: Date.now() }) : null;
        apply({ recorded: [transaction(db, () => saveChange(db, { ...change, landing: wanted }))], told: [] });
        if (!landing) return c.json({ change: getChange(db, id) });
        const result = await advance({ db, github, apply }, app, id).catch((err: unknown) => {
          console.error(err);
          apply({ recorded: [transaction(db, () => saveChange(db, { ...getChange(db, id)!, landing: null }))], told: [] });
          throw new HttpError(502, "GitHub didn't do it. Check that Kaisha's app may use this repository, then try again.");
        });
        if ("problem" in result) throw new HttpError(409, result.problem);
        return c.json({ change: result.change });
      });
    })

    /** Told by whoever deploys. It may be older than what was live before: that's how a rollback looks. */
    .post("/live", async (c) => {
      const { repo: name, commit } = await parseBody(c, LiveRequest);
      const app = getApp(db);
      const isNew = unknownRepos(db).includes(name);
      if (!app || (!isNew && !getRepo(db, name))) throw new HttpError(404, `${name} isn't a repository the team works in. GET /api/snapshot lists them in \`repos\`.`);
      return inTurn(async () => {
        if (isNew) await meetRepo({ db, live, github }, app, name);
        const history = await (await github.repo(app, name)).history(commit).catch((err: unknown) => {
          console.error(err);
          throw new HttpError(502, `GitHub couldn't find ${commit} in ${name}. Has it been pushed?`);
        });
        const deployed = { sha: history[0]!.sha, at: Date.now() };
        const recorded = transaction(db, () => [
          saveRepo(db, { ...getRepo(db, name)!, live: deployed }),
          ...landedIn(db, name)
            .map((change) => ({ change, isLive: isInHistory(change, history) }))
            .filter(({ change, isLive }) => change.isLive !== isLive)
            .map(({ change, isLive }) => saveChange(db, { ...change, isLive })),
        ]);
        apply({ recorded, told: [] });
        return c.json({ repo: getRepo(db, name) });
      });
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
export function missed(deliveries: readonly Delivery[]): Delivery["id"][] {
  const ours = deliveries.filter((d) => EVENTS.includes(d.event));
  return [...new Set(ours.map((d) => d.guid))]
    .map((guid) => ours.filter((d) => d.guid === guid))
    .filter((tries) => tries.length < 4 && !tries.some((t) => t.status_code >= 200 && t.status_code < 300))
    .map((tries) => tries[0]!.id)
    .reverse(); // oldest first
}

type MeetDeps = Pick<GitHubDeps, "db" | "live" | "github">;

/** Looks at the main branch of a repository the team has just begun using. */
async function meetRepo({ db, live, github }: MeetDeps, app: App, name: string): Promise<void> {
  const repo = await github.repo(app, name);
  const branch = await repo.mainBranch();
  const [commit, runs] = await Promise.all([repo.commit(branch), repo.checkRuns(`heads/${branch}`)]);
  if (getRepo(db, name)) return; // a push told us meanwhile
  live.broadcast(transaction(db, () => saveRepo(db, { name, branch, ...commit, checks: resultOf(runs), live: null })));
}

async function meetRepos(deps: MeetDeps): Promise<void> {
  const app = getApp(deps.db);
  if (!app) return;
  for (const name of unknownRepos(deps.db)) await meetRepo(deps, app, name);
}

/** GitHub tries once, so whatever happened while we were down has to be asked for. */
export async function catchUp({ db, live, github }: MeetDeps): Promise<void> {
  const app = getApp(db);
  if (!app) return;
  for (const id of missed(await github.deliveries(app))) {
    await github.redeliver(app, id).catch((err: unknown) => console.error("GitHub won't send this again:", err));
  }
  await meetRepos({ db, live, github });
}
