/** Email slice: the user's own mailbox. Private to its owner, and to agents they've let in. */
import { SendMailRequest, showAs, type MailThreadsResponse } from "@kaisha/protocol";
import { Hono, type Context } from "hono";
import type { AuthedEnv } from "../auth";
import type { Db } from "../db";
import { HttpError, parseBody } from "../http";
import type { Broadcaster } from "../sync";
import type { MailGateway } from "./gmail";
import { replyHeaders } from "./rules";
import { claimSend, listThreads, mailSource, markThreadSeen, senderName, settleSend, threadMessages } from "./store";

const PAGE = 50;
const MAYBE_SENT = "This may already have been sent. Check your Sent mail in Gmail before trying again.";

/** The person whose mailbox this is, which isn't who's asking when that's an agent. */
function owner(c: Context<AuthedEnv>): string {
  const id = c.get("mailUserId");
  if (!id) throw new HttpError(403, "You don't have access to email. Your person can turn it on in Kaisha's settings.");
  return id;
}

export function mailRoutes({ db, live, mail }: { db: Db; live: Broadcaster; mail: MailGateway }) {
  return new Hono<AuthedEnv>()
    .get("/threads", (c) => {
      const before = Number(c.req.query("before")) || Number.MAX_SAFE_INTEGER;
      const threads = listThreads(db, owner(c), before, PAGE + 1);
      return c.json<MailThreadsResponse>({ threads: threads.slice(0, PAGE), hasMore: threads.length > PAGE });
    })

    .get("/threads/:id", (c) => {
      const messages = threadMessages(db, owner(c), c.req.param("id"));
      if (!messages.length) throw new HttpError(404, "This email isn't here any more");
      return c.json({ messages });
    })

    .post("/threads/:id/read", (c) => {
      const me = owner(c);
      markThreadSeen(db, live, me, c.req.param("id"));
      mail.changed(me);
      return c.json({ ok: true });
    })

    .get("/messages/:id/attachments/:index", async (c) => {
      const me = owner(c);
      const source = mailSource(db, me, c.req.param("id"));
      if (!source) throw new HttpError(404, "Email not found");
      const file = await mail.attachment(me, source.uid, Number(c.req.param("index")));
      if (!file) throw new HttpError(502, "Couldn't get that from Gmail. Try again in a minute.");
      // From a stranger, so it's only ever a picture or a download, never a page on our own address.
      const isPicture = showAs({ type: file.type, state: "ready" }) === "image";
      return c.body(new Uint8Array(file.content), 200, {
        "content-type": isPicture ? file.type : "application/octet-stream",
        "content-disposition": `${isPicture ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(Buffer.from(file.name).toString())}`,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, max-age=86400", // Gmail takes a while to hand them over
      });
    })

    .post("/send", async (c) => {
      const req = await parseBody(c, SendMailRequest);
      const me = owner(c);
      const address = mail.addressOf(me);
      if (!address) throw new HttpError(400, "No email account is connected");
      const original = req.replyToId === null ? null : mailSource(db, me, req.replyToId);
      if (req.replyToId !== null && !original) throw new HttpError(404, "The email you're answering isn't here any more");

      const claim = claimSend(db, me, req.clientId);
      if (claim === "sent") return c.json({ ok: true });
      if (claim === "sending") throw new HttpError(409, MAYBE_SENT);
      const result = await mail.send(me, {
        from: { name: senderName(db, me), address },
        to: req.to,
        cc: req.cc,
        subject: req.subject,
        text: req.body,
        ...(original && replyHeaders(original)),
      });
      if (result.status === "unknown") throw new HttpError(409, MAYBE_SENT);
      settleSend(db, me, req.clientId, result.status === "sent");
      if (result.status === "refused") throw new HttpError(400, `Gmail didn't accept it: ${result.reason}`);
      return c.json({ ok: true });
    });
}
