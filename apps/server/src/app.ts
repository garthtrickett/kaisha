import { createAlerts, type AlertDeps } from "./alerts";
import { setTimeout as sleep } from "node:timers/promises";
import { SESSION_COOKIE, type EventsResponse, type Inbox, type Snapshot } from "@kaisha/protocol";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { requireUser, signedIn, viewerFor } from "./access";
import { agentRoutes } from "./agents";
import { authRoutes, listUsers, meRoutes, type AuthDeps, type AuthedEnv, type Viewer } from "./auth";
import { canSeeMessage, changeStoredMessage, chatRoutes, listChannels, messagesById, unreadFor, type ChatDeps } from "./chat";
import { createCalls, type CallDeps } from "./calls";
import { followInbox, mailRoutes, type MailGateway } from "./email";
import { fileRoutes, mediaWork, type MediaTools } from "./files";
import { githubRoutes, listCode, listRepos, type GitHubDeps } from "./github";
import { HttpError } from "./http";
import { inboxRoutes, openItems } from "./inbox";
import { issueRoutes, listIssues } from "./issues";
import { mcpRoutes } from "./mcp";
import { mentionRoutes } from "./mentions";
import { listResources, resourceRoutes } from "./resources";
import { pushRoutes } from "./push";
import { changeSupportMessage, portalRoutes, supportRoutes, supportSnapshot, type SupportDeps } from "./support";
import { apiReference } from "./reference";
import { backlog, currentSeq } from "./sync";

/** Under a minute, so nothing in between gives up on the connection first. */
const MAX_WAIT_S = 50;

export type AppDeps = AuthDeps & Omit<ChatDeps, "onMessage"> & SupportDeps & GitHubDeps & AlertDeps & Pick<CallDeps, "voice"> & { mail: MailGateway; media: MediaTools | null };

export function createApp(deps: AppDeps) {
  const { db, live, filesDir, media } = deps;
  const work = mediaWork({
    db,
    filesDir,
    media,
    announce: ({ kind, messageId }, write) => (kind === "chat" ? changeStoredMessage : changeSupportMessage)(db, live, messageId, write),
  });
  const alerts = createAlerts(deps);
  const chat: ChatDeps = { ...deps, onMessage: alerts.arrived };
  const calls = createCalls({ ...chat, voice: deps.voice });
  const app = new Hono<AuthedEnv>();

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: "Internal error" }, 500);
  });

  app.get("/api/health", (c) => c.json({ ok: true }));
  app.route("/api/auth", authRoutes(deps));
  app.route("/api/support", portalRoutes({ ...deps, work }));
  const github = githubRoutes(deps);
  app.route("/api/github", github.open);

  app.get("/api/docs", (c) => c.text(apiReference(deps.appUrl), 200, { "content-type": "text/markdown; charset=utf-8" }));

  app.use("/api/*", requireUser(db));
  app.route("/api/me", meRoutes(deps));
  app.route("/api/agents", agentRoutes(deps));
  app.get("/api/events", (c) => {
    const after = Number(c.req.query("after"));
    if (!c.req.query("after") || !Number.isSafeInteger(after) || after < 0) {
      throw new HttpError(400, "Pass ?after=<seq>, starting with the snapshot's seq");
    }
    return c.json<EventsResponse>({ frames: [...backlog(db, after, c.var)], seq: currentSeq(db) });
  });

  const inboxFor = (viewer: Viewer): Inbox => {
    const items = openItems(db, viewer.user.id).filter((i) => viewer.support !== "none" || i.cause.kind !== "support");
    const messageIds = items.flatMap((i) => (i.cause.kind === "message" ? [i.cause.messageId] : []));
    return { items, messages: messagesById(db, messageIds) };
  };
  /** With `?wait=<seconds>` it answers as soon as something is unread, so an agent can sleep until it's needed. */
  app.get("/api/inbox", async (c) => {
    const until = Date.now() + Math.min(MAX_WAIT_S, Number(c.req.query("wait")) || 0) * 1000;
    let viewer: Viewer = c.var;
    for (;;) {
      const inbox = inboxFor(viewer);
      if (Date.now() >= until || c.req.raw.signal.aborted || inbox.items.some((i) => i.state === "unread")) return c.json(inbox);
      await sleep(Math.min(1000, until - Date.now()));
      // Access may have been taken away meanwhile.
      viewer = signedIn(viewerFor(db, c.req.header("authorization"), getCookie(c, SESSION_COOKIE)));
    }
  });
  app.get("/api/snapshot", (c) => {
    const me = c.get("user");
    const mailUserId = c.get("mailUserId");
    return c.json<Snapshot>({
      me,
      users: listUsers(db),
      channels: listChannels(db, me.id),
      issues: listIssues(db),
      unread: unreadFor(db, me.id),
      inbox: inboxFor(c.var),
      mailbox: mailUserId && deps.mail.addressOf(mailUserId),
      ...(c.get("support") !== "none" ? supportSnapshot(db) : { companies: [], contacts: [], conversations: [] }),
      resources: listResources(db),
      code: listCode(db),
      repos: listRepos(db),
      alerts: alerts.listFor(me)?.slice() ?? null,
      calls: calls.listFor(me.id),
      seq: currentSeq(db),
    });
  });
  app.route(
    "/api/files",
    fileRoutes({
      db,
      filesDir,
      work,
      media,
      canSee: ({ kind, messageId }, { user, support }) => (kind === "chat" ? canSeeMessage(db, messageId, user.id) : support !== "none"),
    }),
  );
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
  app.route("/api/github", github.team);
  app.route("/api/push", pushRoutes(deps));
  app.route("/api/alerts", alerts.routes);
  app.route("/api/resources", resourceRoutes(deps));
  app.route("/api/mentions", mentionRoutes(deps));
  app.route("/api", chatRoutes(chat));
  app.route("/api", calls.routes);
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));
  app.route("/mcp", mcpRoutes({ db, appUrl: deps.appUrl, request: (path, init) => app.request(path, init) }));
  // Agents look here for a way to sign in. There's none, and the web app's page would confuse them.
  // Android looks for assetlinks.json, one of the web app's files.
  app.all("/.well-known/*", (c, next) => (c.req.path === "/.well-known/assetlinks.json" ? next() : c.json({ error: "Not found" }, 404)));

  return app;
}
