/** The impure shell: HTTP server, WebSocket upgrades and static files. */
import { existsSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { relative } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { SESSION_COOKIE } from "@kaisha/protocol";
import type { Context } from "hono";
import { WebSocketServer } from "ws";
import { viewerFor } from "./access";
import { createApp, type AppDeps } from "./app";
import { revokeDisallowedSessions } from "./auth";
import { ensureDefaultChannel } from "./chat";
import { connectGmail, type Mailbox } from "./email";
import { deleteAbandonedFiles } from "./files";
import { catchUp, createGitHub } from "./github";
import { createNotify } from "./push";
import { Hub } from "./sync";

export interface ServerOptions extends Omit<AppDeps, "live" | "notify" | "mail" | "github"> {
  /** Gmail accounts to connect, each to the person with that address. */
  mailboxes?: readonly Mailbox[];
  port: number;
  host: string;
  /** Built web app to serve, if present. */
  webDist?: string;
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/** Browsers always send Origin on WebSocket handshakes; block cross-site ones. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function parseAfter(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function startServer(opts: ServerOptions): Promise<{ server: Server; port: number }> {
  const { db } = opts;
  ensureDefaultChannel(db);
  revokeDisallowedSessions(db, opts.allowedEmails, opts.devLogin);

  deleteAbandonedFiles(db, opts.filesDir);

  const hub = new Hub();
  const mail = connectGmail(db, hub, opts.mailboxes ?? []);
  const github = createGitHub(fetch);
  const app = createApp({ ...opts, live: hub, mail, github, notify: createNotify(db, opts.appUrl) });

  const askForMissed = () => void catchUp({ db, live: hub, github }).catch((err: unknown) => console.error("Could not catch up with GitHub:", err));
  setTimeout(askForMissed, 5000).unref(); // once we can take what it sends
  setInterval(askForMissed, 60 * 60_000).unref();

  if (opts.webDist && existsSync(opts.webDist)) {
    const root = relative(process.cwd(), opts.webDist);
    // Built assets have content hashes in their names; everything else must be rechecked after a deploy.
    const onFound = (path: string, c: Context) => {
      c.header("cache-control", path.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
      // Pages opened from an email's links get no handle on this one, and nobody can frame it.
      c.header("cross-origin-opener-policy", "same-origin");
      c.header("content-security-policy", "frame-ancestors 'none'");
    };
    app.use("/*", serveStatic({ root, onFound }));
    app.get("*", serveStatic({ path: `${root}/index.html`, onFound }));
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port: opts.port, hostname: opts.host }, (info) =>
      resolve({ server, port: info.port }),
    ) as Server;

    server.requestTimeout = 60 * 60_000; // a long video over a phone connection

    server.on("upgrade", (req, socket, head) => {
      const reject = (status: string) => {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws") return reject("404 Not Found");
      if (!sameOrigin(req)) return reject("403 Forbidden");
      const viewer = viewerFor(db, req.headers.authorization, cookie(req, SESSION_COOKIE));
      if (!viewer) return reject("401 Unauthorized");
      const after = parseAfter(url.searchParams.get("after"));
      wss.handleUpgrade(req, socket, head, (ws) => hub.accept(db, ws, viewer, after));
    });
  });
}

