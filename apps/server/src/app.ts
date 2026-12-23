import type { Snapshot } from "@kaisha/protocol";
import { Hono } from "hono";
import { authRoutes, listUsers, meRoutes, requireUser, type AuthDeps, type AuthedEnv } from "./auth";
import { chatRoutes, fileRoutes, listChannels, messagesById, unreadFor, type ChatDeps } from "./chat";
import { followInbox, mailRoutes, type MailGateway } from "./email";
import { HttpError } from "./http";
import { inboxRoutes, openItems } from "./inbox";
import { issueRoutes, listIssues } from "./issues";
import { pushRoutes } from "./push";
import { portalRoutes, supportRoutes, supportSnapshot, type SupportDeps } from "./support";
import { currentSeq } from "./sync";

export type AppDeps = AuthDeps & ChatDeps & SupportDeps & { mail: MailGateway };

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
  app.route("/api/support", portalRoutes(deps));

  app.use("/api/*", requireUser(db));
  app.route("/api/me", meRoutes(deps));
  app.get("/api/snapshot", (c) => {
    const me = c.get("user");
    const items = openItems(db, me.id);
    return c.json<Snapshot>({
      me,
      users: listUsers(db),
      channels: listChannels(db, me.id),
      issues: listIssues(db),
      unread: unreadFor(db, me.id),
      inbox: {
        items,
        messages: messagesById(db, items.flatMap((i) => (i.cause.kind === "message" ? [i.cause.messageId] : []))),
      },
      mailbox: deps.mail.addressOf(me.id),
      ...supportSnapshot(db),
      seq: currentSeq(db),
    });
  });
  app.route("/api/files", fileRoutes(deps));
  app.route("/api/issues", issueRoutes(deps));
  app.route(
    "/api/inbox",
    inboxRoutes({
      ...deps,
      onChange: (userId, before, after) => {
        followInbox(db, deps.live, userId, before, after);
        deps.mail.changed(userId);
      },
    }),
  );
  app.route("/api/mail", mailRoutes(deps));
  app.route("/api/customers", supportRoutes(deps));
  app.route("/api/push", pushRoutes(deps));
  app.route("/api", chatRoutes(deps));
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  return app;
}
