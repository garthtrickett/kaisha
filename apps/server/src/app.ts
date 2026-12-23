import type { Snapshot } from "@kaisha/protocol";
import { Hono } from "hono";
import { authRoutes, listUsers, requireUser, type AuthedEnv } from "./auth";
import { chatRoutes, listChannels } from "./chat";
import type { Db } from "./db";
import { HttpError } from "./http";
import { currentSeq, type Broadcaster } from "./sync";

export interface AppDeps {
  db: Db;
  live: Broadcaster;
  /** Name-only sign-in. Development and early dogfooding only. */
  devLogin: boolean;
  secureCookies: boolean;
}

export function createApp(deps: AppDeps) {
  const { db } = deps;
  const app = new Hono<AuthedEnv>();

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: "Internal error" }, 500);
  });

  app.get("/api/health", (c) => c.json({ ok: true }));
  app.route("/api/auth", authRoutes(deps));

  app.use("/api/*", requireUser(db));
  app.get("/api/me", (c) => c.json({ user: c.get("user") }));
  app.get("/api/snapshot", (c) =>
    c.json<Snapshot>({
      me: c.get("user"),
      users: listUsers(db),
      channels: listChannels(db),
      seq: currentSeq(db),
    }),
  );
  app.route("/api", chatRoutes(deps));
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  return app;
}
