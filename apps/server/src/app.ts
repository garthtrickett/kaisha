import type { Snapshot } from "@kaisha/protocol";
import { Hono } from "hono";
import { authRoutes, listUsers, meRoutes, requireUser, type AuthDeps, type AuthedEnv } from "./auth";
import { chatRoutes, listChannels } from "./chat";
import { HttpError } from "./http";
import { currentSeq } from "./sync";

export type AppDeps = AuthDeps;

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
  app.route("/api/me", meRoutes(deps));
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
