import { createHmac, generateKeyPairSync } from "node:crypto";
import type { CodeChange, Snapshot } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { catchUp, createGitHub } from "../src/github";
import { setup } from "./helpers";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const APP = {
  client_id: "Iv1",
  name: "Kaisha",
  html_url: "https://github.com/apps/kaisha-test",
  pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  webhook_secret: "shh",
};

/** Kaisha connected to a pretend GitHub, with issues KAI-1 to KAI-3. */
async function world() {
  const asked: string[] = [];
  const sent: unknown[] = [];
  const answers: Record<string, unknown> = {
    "POST /app-manifests/good/conversions": APP,
    "GET /app/installations": [{ id: 5 }],
    "POST /app/installations/5/access_tokens": { token: "t", expires_at: "2999-01-01T00:00:00Z" },
    "GET /repos/acme/app/installation": { id: 5 },
    "GET /repos/acme/app": { default_branch: "main" },
    "GET /repos/acme/app/commits/main": { sha: "m0", commit: { message: "Before\n\nMore", author: { name: "Al" }, committer: { date: "1970-01-01T00:00:00Z" } }, author: null },
    "GET /repos/acme/app/commits/heads/main/check-runs": { check_runs: [{ status: "completed", conclusion: "success" }] },
    "GET /installation/repositories": { repositories: [{ full_name: "acme/app", private: true }] },
  };
  const fetchGitHub = (async (url: string, init: RequestInit) => {
    const route = `${init.method} ${new URL(url).pathname}`;
    asked.push(route);
    if (init.body) sent.push(JSON.parse(String(init.body)));
    if (answers[route] instanceof String) return new Response(String(answers[route])); // as is
    if (answers[route] === "conflict") return Response.json({}, { status: 409 });
    return route in answers ? Response.json(answers[route]) : Response.json({}, { status: 404 });
  }) as typeof fetch;
  const t = setup({ github: fetchGitHub });
  const alice = await t.login("alice");
  const connect = async () => {
    const { action, manifest } = await (await t.call(alice, "/api/github/connect", {})).json();
    const state = new URL(action).searchParams.get("state");
    return { manifest: JSON.parse(manifest), back: (code: string) => t.app.request(`/api/github/created?code=${code}&state=${state}`) };
  };
  await (await connect()).back("good");
  for (const title of ["One", "Two", "Three"]) await t.call(alice, "/api/issues", { title });

  const hook = (event: string, body: unknown, secret = APP.webhook_secret) => {
    const text = JSON.stringify(body);
    const signature = `sha256=${createHmac("sha256", secret).update(text).digest("hex")}`;
    return t.app.request("/api/github/webhook", { method: "POST", body: text, headers: { "x-github-event": event, "x-hub-signature-256": signature } });
  };
  let clock = 1000;
  type Commit = { id: string; message: string; distinct?: boolean };
  const push = (branch: string, commits: Commit[], over: { deleted?: boolean; at?: number } = {}) => {
    const full = commits.map((c) => ({ distinct: true, url: `https://github.com/acme/app/commit/${c.id}`, author: { name: "Al", username: "al" }, ...c }));
    return hook("push", {
      ref: `refs/heads/${branch}`,
      after: commits.at(-1)?.id ?? "0000",
      deleted: over.deleted ?? false,
      pusher: { name: "al" },
      head_commit: full.at(-1) ?? null,
      commits: full,
      repository: { full_name: "acme/app", html_url: "https://github.com/acme/app", default_branch: "main", pushed_at: over.at ?? clock++ },
    });
  };
  const checks = (sha: string, ...runs: [status: string, conclusion: string | null][]) => {
    answers[`GET /repos/acme/app/commits/${sha}/check-runs`] = { check_runs: runs.map(([status, conclusion]) => ({ status, conclusion })) };
    return hook("check_run", { check_run: { head_sha: sha }, repository: { full_name: "acme/app" }, installation: { id: 5 } });
  };
  const snapshot = async (cookie = alice): Promise<Snapshot> => (await t.call(cookie, "/api/snapshot")).json();
  const code = async (): Promise<CodeChange[]> => (await snapshot()).code;
  const statuses = async () => (await snapshot()).issues.map((i) => i.status);
  return { ...t, alice, answers, asked, sent, fetchGitHub, connect, hook, push, checks, snapshot, code, statuses };
}

describe("connecting GitHub", () => {
  it("makes an app that only its owner can use, then asks which repositories", async () => {
    const { connect, call, alice, app } = await world();
    const { manifest, back } = await connect();
    expect(manifest).toMatchObject({ public: false, hook_attributes: { url: "http://kaisha.test/api/github/webhook" }, default_events: ["push", "check_run"] });
    const done = await back("good");
    expect(done.headers.get("location")).toBe("https://github.com/apps/kaisha-test/installations/new");
    expect((await back("good")).status).toBe(401); // works once
    expect((await app.request("/api/github/created?code=good&state=guess")).status).toBe(401);
    const status = await (await call(alice, "/api/github")).text();
    expect(JSON.parse(status)).toMatchObject({ app: { name: "Kaisha" }, repos: [{ name: "acme/app", private: true }] });
    expect(status).not.toMatch(/PRIVATE KEY|shh/);
  });

  it("is for people, and can be done again if the app is deleted on GitHub", async () => {
    const { answers, call, alice, app } = await world();
    const { key } = await (await call(alice, "/api/agents", { name: "helper" })).json();
    expect((await app.request("/api/github/connect", { method: "POST", headers: { authorization: `Bearer ${key}` } })).status).toBe(403);
    delete answers["GET /app/installations"];
    expect(await (await call(alice, "/api/github")).json()).toEqual({ app: null, repos: [] });
  });

  it("refuses what GitHub didn't sign", async () => {
    const { hook, code, app } = await world();
    expect((await hook("push", {}, "wrong")).status).toBe(401);
    expect((await app.request("/api/github/webhook", { method: "POST", body: "{}" })).status).toBe(401);
    expect(await code()).toEqual([]);
  });
});

describe("pushes", () => {
  it("show a branch on its issue and start it", async () => {
    const { push, code, statuses } = await world();
    await push("kai-2", [{ id: "a1", message: "First try\n\nDetails" }]);
    expect(await code()).toMatchObject([
      { branch: "kai-2", repo: "acme/app", title: "First try", issues: [2], state: "open", checks: "none", by: "al", url: "https://github.com/acme/app/compare/main...kai-2" },
    ]);
    expect(await statuses()).toEqual(["todo", "in_progress", "todo"]);
  });

  it("link by commit message too, but start only what the branch is named for", async () => {
    const { push, code, statuses } = await world();
    await push("al/kai-1-tidy", [{ id: "a1", message: "Needed for KAI-3, unlike KAI-99" }, { id: "a2", message: "Merge main: KAI-2", distinct: false }]);
    expect(await code()).toMatchObject([{ issues: [1, 3] }]);
    expect(await statuses()).toEqual(["in_progress", "todo", "todo"]);
  });

  it("show every branch where the team works, for as long as it's open", async () => {
    const { push, code, statuses } = await world();
    await push("elsewhere", [{ id: "b1", message: "Not about any issue" }]);
    expect(await code()).toEqual([]);
    await push("kai-1", [{ id: "a1", message: "Work" }]);
    await push("tidy", [{ id: "b1", message: "Tidy" }], { at: 2000 });
    await push("tidy", [{ id: "b2", message: "Tidy more" }], { at: 3000 });
    expect(await code()).toMatchObject([{ branch: "kai-1" }, { branch: "tidy", issues: [], title: "Tidy more", since: 2_000_000, at: 3_000_000 }]);
    expect(await statuses()).toEqual(["in_progress", "todo", "todo"]);
    await push("tidy", [], { deleted: true, at: 4000 });
    expect(await code()).toMatchObject([{ branch: "kai-1" }]);
  });

  it("land a branch, and finish what it fixes", async () => {
    const { push, code, statuses } = await world();
    await push("kai-1", [{ id: "a1", message: "Fixes KAI-1" }]);
    expect(await statuses()).toEqual(["in_progress", "todo", "todo"]);
    await push("main", [{ id: "a1", message: "Fixes KAI-1", distinct: false }, { id: "m1", message: "Merge branch 'kai-1'" }]);
    expect(await code()).toMatchObject([{ branch: "kai-1", state: "landed", sha: "m1" }]);
    expect(await statuses()).toEqual(["done", "todo", "todo"]);
    await push("kai-1", [], { deleted: true });
    expect(await code()).toMatchObject([{ state: "landed" }]);
  });

  it("count as landed even if the branch's deletion is heard of first", async () => {
    const { push, code } = await world();
    await push("kai-1", [{ id: "a1", message: "Work" }]);
    await push("kai-1", [], { deleted: true });
    await push("main", [{ id: "a1", message: "Work" }, { id: "m1", message: "Merge kai-1" }]);
    expect(await code()).toMatchObject([{ branch: "kai-1", state: "landed" }]);
  });

  it("show a commit made straight on main, once", async () => {
    const { push, code, statuses } = await world();
    const commits = [{ id: "c1", message: "KAI-3: part one" }, { id: "c2", message: "Closes: KAI-2" }, { id: "c3", message: "Unrelated" }];
    await push("main", commits);
    await push("main", commits);
    expect(await code()).toMatchObject([
      { branch: "main", state: "landed", issues: [3], title: "KAI-3: part one", url: "https://github.com/acme/app/commit/c1", sha: "c3" },
      { issues: [2] },
    ]);
    expect(await statuses()).toEqual(["todo", "done", "todo"]);
  });

  it("ignore an old one that arrives late, and note a deleted branch", async () => {
    const { push, code } = await world();
    await push("kai-1", [{ id: "a2", message: "Second" }]);
    await push("kai-1", [{ id: "a1", message: "First" }], { at: 5 });
    expect(await code()).toMatchObject([{ sha: "a2" }]);
    await push("kai-1", [], { deleted: true });
    expect(await code()).toMatchObject([{ state: "deleted", title: "Second" }]);
  });
});

describe("test results", () => {
  it("tell whoever is on the issue when they fail, until they pass", async () => {
    const { push, checks, code, snapshot, notified } = await world();
    await push("kai-1", [{ id: "a1", message: "Try" }]);
    await checks("a1", ["in_progress", null], ["completed", "success"]);
    expect(await code()).toMatchObject([{ checks: "running" }]);
    await checks("a1", ["completed", "failure"], ["in_progress", null]);
    await checks("a1", ["completed", "failure"], ["completed", "success"]);
    expect(await code()).toMatchObject([{ checks: "failed" }]);
    expect((await snapshot()).inbox.items).toMatchObject([{ state: "unread", cause: { kind: "checks", branch: "kai-1", issueNumber: 1 } }]);
    expect(notified.map((n) => n.notification.title)).toEqual(["Tests failed on kai-1"]);

    await push("kai-1", [{ id: "a2", message: "Fix" }]);
    expect(await code()).toMatchObject([{ checks: "none" }]);
    expect((await snapshot()).inbox.items).toHaveLength(1);
    await checks("a2", ["completed", "success"], ["completed", "skipped"]);
    expect(await code()).toMatchObject([{ checks: "passed" }]);
    expect((await snapshot()).inbox.items).toEqual([]);
  });

  it("reach an agent's person too", async () => {
    const { push, checks, snapshot, call, alice, login } = await world();
    const bob = await login("bob");
    const { agent } = await (await call(bob, "/api/agents", { name: "helper" })).json();
    const [issue] = (await snapshot()).issues;
    await call(alice, `/api/issues/${issue!.id}`, { assigneeId: agent.user.id }, "PATCH");
    await push("kai-1", [{ id: "a1", message: "Try" }]);
    await checks("a1", ["completed", "failure"]);
    expect((await snapshot(bob)).inbox.items).toMatchObject([{ cause: { kind: "checks" } }]);
  });

  it("follow the main branch once landed, and ignore commits that aren't ours", async () => {
    const { push, checks, code, asked } = await world();
    await push("kai-1", [{ id: "a1", message: "Try" }]);
    await push("main", [{ id: "a1", message: "Try" }, { id: "m1", message: "Merge" }]);
    await checks("zz", ["completed", "failure"]);
    expect(asked.join()).not.toContain("/commits/zz/");
    await checks("m1", ["completed", "failure"]);
    expect(await code()).toMatchObject([{ state: "landed", checks: "failed" }]);
  });

  it("are asked for again when they didn't arrive", async () => {
    const { db, live, answers, asked, fetchGitHub } = await world();
    const delivery = (id: number, guid: string, status_code: number, event = "push") => ({ id, guid, event, status_code });
    answers["GET /app/hook/deliveries"] = [
      delivery(9, "retried", 200),
      delivery(8, "newer", 502),
      delivery(7, "retried", 502),
      delivery(6, "older", 0, "check_run"),
      delivery(5, "ping", 502, "ping"),
      ...[4, 3, 2, 1].map((id) => delivery(id, "hopeless", 500)),
      delivery(0, "refused", 500),
    ];
    for (const id of [6, 8]) answers[`POST /app/hook/deliveries/${id}/attempts`] = {};
    await catchUp({ db, live, github: createGitHub(fetchGitHub) });
    const attempts = () => asked.filter((a) => a.endsWith("/attempts")).map((a) => a.split("/")[4]);
    expect(attempts()).toEqual(["0", "6", "8"]);

    // Their ids are larger than a number can hold exactly.
    answers["GET /app/hook/deliveries"] = new String('[{"id":3861194028924108801,"guid":"big","event":"push","status_code":502}]');
    await catchUp({ db, live, github: createGitHub(fetchGitHub) });
    expect(attempts().at(-1)).toBe("3861194028924108801");
  });
});

describe("the main branch", () => {
  it("tells everyone when it breaks, until it's fixed", async () => {
    const { push, checks, snapshot, login, call, alice, notified } = await world();
    const bob = await login("bob");
    await call(alice, "/api/agents", { name: "helper" });
    await push("main", [{ id: "m1", message: "KAI-1: oops" }]);
    await checks("m1", ["completed", "failure"]);
    for (const cookie of [alice, bob]) {
      expect((await snapshot(cookie)).inbox.items).toMatchObject([{ state: "unread", cause: { kind: "main", repo: "acme/app", title: "KAI-1: oops", by: "al" } }]);
    }
    expect(notified).toMatchObject([{ to: { length: 2 }, notification: { title: "main is broken in acme/app" } }]);

    await push("main", [{ id: "m2", message: "Put it back" }]); // about no issue, but it still counts
    expect((await snapshot()).repos).toMatchObject([{ name: "acme/app", branch: "main", sha: "m2", checks: "none" }]);
    await checks("m2", ["completed", "success"]);
    expect((await snapshot(bob)).inbox.items).toEqual([]);
    expect((await snapshot()).repos).toMatchObject([{ checks: "passed" }]);
  });

  it("stays out of sight in repositories the team doesn't use", async () => {
    const { push, checks, snapshot, asked } = await world();
    const before = asked.length;
    await push("main", [{ id: "m1", message: "Something private" }]);
    await checks("m1", ["completed", "failure"]);
    expect(await snapshot()).toMatchObject({ repos: [], code: [], inbox: { items: [] } });
    expect(asked).toHaveLength(before);
  });

  it("is looked up as soon as the team starts using a repository", async () => {
    const { push, snapshot } = await world();
    await push("kai-1", [{ id: "a1", message: "Work" }]);
    await expect.poll(async () => (await snapshot()).repos).toMatchObject([{ sha: "m0", title: "Before", by: "Al", checks: "passed" }]);
  });
});

describe("what's live", () => {
  it("is what was deployed and everything before it, until it's rolled back", async () => {
    const { push, call, alice, answers, snapshot, code } = await world();
    const commit = (sha: string, seconds: number) => ({ sha, commit: { message: sha, author: { name: "Al" }, committer: { date: new Date(seconds * 1000).toISOString() } }, author: null });
    const deploy = async (...history: ReturnType<typeof commit>[]) => {
      answers["GET /repos/acme/app/commits"] = history;
      return call(alice, "/api/github/live", { repo: "acme/app", commit: "HEAD" });
    };
    expect((await deploy()).status).toBe(404); // not a repository we use yet
    await push("main", [{ id: "m1", message: "KAI-1: one" }], { at: 100 });
    await push("main", [{ id: "m2", message: "KAI-2: two" }], { at: 200 });
    await push("main", [{ id: "m3", message: "KAI-3: three" }], { at: 300 });
    const isLive = async () => (await code()).map((c) => c.isLive);
    expect(await isLive()).toEqual([false, false, false]);

    // m1 is too old to be on the list GitHub gives.
    expect((await deploy(commit("m2", 200), commit("x", 150))).status).toBe(200);
    expect(await isLive()).toEqual([true, true, false]);
    expect((await snapshot()).repos).toMatchObject([{ sha: "m3", live: { sha: "m2" } }]);
    await deploy(commit("m3", 300), commit("m2", 200), commit("x", 150));
    expect(await isLive()).toEqual([true, true, true]);
    await deploy(commit("m1", 100), commit("w", 50));
    expect(await isLive()).toEqual([true, false, false]);
    await push("main", [{ id: "m4", message: "More" }]);
    expect((await snapshot()).repos).toMatchObject([{ sha: "m4", live: { sha: "m1" } }]);
  });

  it("can be told before we had a chance to look at the repository", async () => {
    const { push, call, alice, answers, asked, snapshot } = await world();
    const about = "GET /repos/acme/app";
    const answer = answers[about];
    delete answers[about]; // GitHub is having a moment
    await push("kai-1", [{ id: "a1", message: "Work" }]);
    await expect.poll(() => asked).toContain(about);
    expect((await snapshot()).repos).toEqual([]);

    answers[about] = answer;
    answers["GET /repos/acme/app/commits"] = [{ sha: "m0", commit: { message: "Before", author: { name: "Al" }, committer: { date: "1970-01-01T00:00:00Z" } }, author: null }];
    expect((await call(alice, "/api/github/live", { repo: "acme/app", commit: "m0" })).status).toBe(200);
    expect((await snapshot()).repos).toMatchObject([{ sha: "m0", live: { sha: "m0" } }]);
  });
});

describe("landing", () => {
  /** kai-1 is pushed, and GitHub says how it compares with the main branch. */
  async function branch({ ahead = 1, behind = 0, mainTested = true } = {}) {
    const w = await world();
    const { answers, push, call, alice } = w;
    const runs = (...conclusions: (string | null)[]) => ({ check_runs: conclusions.map((conclusion) => ({ status: conclusion ? "completed" : "in_progress", conclusion })) });
    /** The branch's newest commit. */
    const at = (sha: string, how: { ahead?: number; behind?: number; runs?: unknown } = {}) => {
      answers["GET /repos/acme/app/git/ref/heads/kai-1"] = { object: { sha } };
      answers[`GET /repos/acme/app/compare/main...${sha}`] = { ahead_by: how.ahead ?? 1, behind_by: how.behind ?? 0 };
      answers[`GET /repos/acme/app/commits/${sha}/check-runs`] = how.runs ?? runs();
    };
    answers["GET /repos/acme/app/commits/heads/main/check-runs"] = mainTested ? runs("success") : runs();
    answers["POST /repos/acme/app/merges"] = { sha: "m1" };
    answers["DELETE /repos/acme/app/git/refs/heads/kai-1"] = {};
    at("a1", { ahead, behind, runs: mainTested ? runs("success") : runs() });
    await push("kai-1", [{ id: "a1", message: "Work" }]);
    const land = async (landing = true, cookie = alice) => {
      const res = await call(cookie, "/api/github/land", { id: "acme/app:kai-1", landing });
      return { status: res.status, ...(await res.json()) };
    };
    const merges = () => w.sent.filter((b) => (b as { base?: string }).base);
    return { ...w, runs, at, land, merges };
  }

  it("merges what was tested, deletes the branch and finishes the issue", async () => {
    const { land, merges, asked, push, code, statuses } = await branch();
    expect(await land()).toMatchObject({ status: 200, change: { state: "landed", sha: "m1" } });
    expect(merges()).toEqual([{ base: "main", head: "a1", commit_message: "Land kai-1: Work\n\nFixes KAI-1" }]);
    expect(asked).toContain("DELETE /repos/acme/app/git/refs/heads/kai-1");
    await push("kai-1", [], { deleted: true });
    await push("main", [{ id: "a1", message: "Work" }, { id: "m1", message: "Land kai-1: Work\n\nFixes KAI-1" }]);
    expect(await code()).toMatchObject([{ state: "landed", title: "Work" }]);
    expect(await statuses()).toEqual(["done", "todo", "todo"]);
    expect(await land()).toMatchObject({ status: 200 }); // repeating it is harmless
    expect(merges()).toHaveLength(1);
  });

  it("brings the branch up to date first, and lands it once its tests pass", async () => {
    const { land, merges, at, runs, push, checks, code, answers } = await branch({ behind: 2 });
    answers["POST /repos/acme/app/merges"] = { sha: "u1" };
    expect(await land()).toMatchObject({ status: 200, change: { state: "open", sha: "u1", checks: "none", title: "Work" } });
    expect(merges()).toEqual([{ base: "kai-1", head: "main", commit_message: "Merge main into kai-1" }]);
    at("u1", { ahead: 2, runs: runs(null) });
    await push("kai-1", [{ id: "u1", message: "Merge main into kai-1" }]); // our own, so it stays wanted
    await checks("u1", ["in_progress", null]);
    expect(await code()).toMatchObject([{ state: "open", checks: "running", landing: {} }]);
    answers["POST /repos/acme/app/merges"] = { sha: "m1" };
    await checks("u1", ["completed", "success"]);
    expect(await code()).toMatchObject([{ state: "landed", sha: "m1" }]);
    expect(merges()).toHaveLength(2);
  });

  it("waits for tests that haven't started, unless the repository has none", async () => {
    const waiting = await branch();
    waiting.at("a1");
    expect(await waiting.land()).toMatchObject({ change: { state: "open", landing: {} } });
    expect(waiting.merges()).toEqual([]);
    expect(await waiting.land(false)).toMatchObject({ change: { landing: null } });
    await waiting.checks("a1", ["completed", "success"]);
    expect(await waiting.code()).toMatchObject([{ state: "open" }]);

    const untested = await branch({ mainTested: false });
    expect(await untested.land()).toMatchObject({ change: { state: "landed" } });
  });

  it("is called off when tests fail or someone pushes, and tells whoever asked", async () => {
    const { land, at, runs, checks, push, code, snapshot, login, merges } = await branch();
    const bob = await login("bob");
    at("a1", { runs: runs(null) });
    await land(true, bob);
    await checks("a1", ["completed", "failure"]);
    expect(await code()).toMatchObject([{ checks: "failed", landing: null }]);
    expect((await snapshot(bob)).inbox.items).toMatchObject([{ cause: { problem: "tests" } }]);
    expect(await land()).toMatchObject({ status: 409, error: "The tests failed on kai-1. Fix them and push, then land it." });

    at("a2", { runs: runs(null) });
    await push("kai-1", [{ id: "a2", message: "Fix" }]);
    await land();
    at("a3", { runs: runs(null) });
    await push("kai-1", [{ id: "a3", message: "More" }]);
    expect(await code()).toMatchObject([{ landing: null }]);
    expect(merges()).toEqual([]);
  });

  it("says why it can't, and leaves everything as it was", async () => {
    const { land, at, answers, code, snapshot, merges } = await branch({ behind: 1 });
    answers["POST /repos/acme/app/merges"] = "conflict";
    expect(await land()).toMatchObject({ status: 409, error: "kai-1 conflicts with main. Merge main into it, push, then land it." });
    expect((await snapshot()).inbox.items).toMatchObject([{ cause: { problem: "conflict" } }]);
    answers["GET /repos/acme/app/git/ref/heads/kai-1"] = { object: { sha: "newer" } };
    expect(await land()).toMatchObject({ status: 409, error: "Someone just pushed to kai-1. Try again in a minute." });
    at("a1", { ahead: 0 });
    expect(await land()).toMatchObject({ status: 409, error: "kai-1 has nothing that isn't on main already." });
    delete answers["GET /repos/acme/app/installation"];
    expect(await land()).toMatchObject({ status: 502 });
    expect(await code()).toMatchObject([{ state: "open", sha: "a1", landing: null }]);
    expect(merges()).toHaveLength(1);
  });

  it("is something agents can do", async () => {
    const { call, alice, app, code } = await branch();
    const { key } = await (await call(alice, "/api/agents", { name: "helper" })).json();
    const use = async (args: object) => {
      const headers = { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "land_branch", arguments: args } });
      return (await app.request("/mcp", { method: "POST", headers, body })).text();
    };
    expect(await use({ issue: "KAI-2" })).toContain("named kai-2");
    expect(await use({})).toContain("Pass the issue or the branch");
    expect(await use({ branch: "kai-1" })).toContain("Landed kai-1 on the main branch of acme/app");
    expect(await code()).toMatchObject([{ state: "landed" }]);
  });
});
