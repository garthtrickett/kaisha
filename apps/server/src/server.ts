/** The impure shell: HTTP server, WebSocket upgrades and static files. */
import { existsSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { relative } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { SESSION_COOKIE } from "@kaisha/protocol";
import { WebSocketServer } from "ws";
import { createApp } from "./app";
import { userForToken } from "./auth";
import { ensureDefaultChannel } from "./chat";
import type { Db } from "./db";
import { Hub } from "./sync";

export interface ServerOptions {
  db: Db;
  port: number;
  host: string;
  devLogin: boolean;
  secureCookies: boolean;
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

  const hub = new Hub();
  const app = createApp({ db, live: hub, devLogin: opts.devLogin, secureCookies: opts.secureCookies });

  if (opts.webDist && existsSync(opts.webDist)) {
    const root = relative(process.cwd(), opts.webDist);
    app.use("/*", serveStatic({ root }));
    app.get("*", serveStatic({ path: `${root}/index.html` }));
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port: opts.port, hostname: opts.host }, (info) =>
      resolve({ server, port: info.port }),
    ) as Server;

    server.on("upgrade", (req, socket, head) => {
      const reject = (status: string) => {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws") return reject("404 Not Found");
      if (!sameOrigin(req)) return reject("403 Forbidden");
      const token = cookie(req, SESSION_COOKIE);
      if (!token || !userForToken(db, token)) return reject("401 Unauthorized");
      const after = parseAfter(url.searchParams.get("after"));
      wss.handleUpgrade(req, socket, head, (ws) => hub.accept(db, ws, after));
    });
  });
}

