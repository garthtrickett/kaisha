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
  const answers: Record<string, unknown> = {
    "POST /app-manifests/good/conversions": APP,
    "GET /app/installations": [{ id: 5 }],
    "POST /app/installations/5/access_tokens": { token: "t", expires_at: "2999-01-01T00:00:00Z" },
    "GET /installation/repositories": { repositories: [{ full_name: "acme/app", private: true }] },
  };
  const fetchGitHub = (async (url: string, init: RequestInit) => {
    const route = `${init.method} ${new URL(url).pathname}`;
    asked.push(route);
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
  return { ...t, alice, answers, asked, fetchGitHub, connect, hook, push, checks, snapshot, code, statuses };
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
    await push("something-else", [{ id: "b1", message: "Nothing to see" }]);
    expect(await code()).toHaveLength(1);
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
    const before = asked.length;
    await checks("zz", ["completed", "failure"]);
    expect(asked).toHaveLength(before);
    await checks("m1", ["completed", "failure"]);
    expect(await code()).toMatchObject([{ state: "landed", checks: "failed" }]);
  });

  it("are asked for again when they didn't arrive", async () => {
    const { db, answers, asked, fetchGitHub } = await world();
    const delivery = (id: number, guid: string, status_code: number, event = "push") => ({ id, guid, event, status_code, delivered_at: "" });
    answers["GET /app/hook/deliveries"] = [
      delivery(9, "retried", 200),
      delivery(8, "newer", 502),
      delivery(7, "retried", 502),
      delivery(6, "older", 0, "check_run"),
      delivery(5, "ping", 502, "ping"),
      ...[4, 3, 2, 1].map((id) => delivery(id, "hopeless", 500)),
    ];
    for (const id of [6, 8]) answers[`POST /app/hook/deliveries/${id}/attempts`] = {};
    await catchUp({ db, github: createGitHub(fetchGitHub) });
    expect(asked.filter((a) => a.endsWith("/attempts"))).toEqual(["POST /app/hook/deliveries/6/attempts", "POST /app/hook/deliveries/8/attempts"]);
  });
});
