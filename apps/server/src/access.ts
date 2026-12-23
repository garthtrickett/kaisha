/** Turns a request's session or API key into who is asking and what they may see. */
import { SESSION_COOKIE } from "@kaisha/protocol";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { agentForKey } from "./agents";
import { userForToken, type AuthedEnv, type Viewer } from "./auth";
import type { Db } from "./db";
import { HttpError } from "./http";

/** A key counts even when there's a session too, so a wrong one never quietly becomes someone else. */
export function viewerFor(db: Db, authorization: string | undefined, session: string | undefined): Viewer | null {
  const key = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
  if (key) {
    const agent = agentForKey(db, key);
    if (!agent) return null;
    const { user, access } = agent;
    return { user, support: access.support, mailUserId: access.email ? user.agentOf : null };
  }
  const user = session ? userForToken(db, session) : null;
  return user && { user, support: "answer", mailUserId: user.id };
}

export function signedIn(viewer: Viewer | null): Viewer {
  if (!viewer) throw new HttpError(401, "Not signed in. Agents need a working key: see /api/docs");
  return viewer;
}

export const requireUser =
  (db: Db): MiddlewareHandler<AuthedEnv> =>
  async (c, next) => {
    const viewer = signedIn(viewerFor(db, c.req.header("authorization"), getCookie(c, SESSION_COOKIE)));
    c.set("user", viewer.user);
    c.set("support", viewer.support);
    c.set("mailUserId", viewer.mailUserId);
    await next();
  };
