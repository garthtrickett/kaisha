/**
 * Support slice, the customer's side: everything behind the support page.
 *
 * These routes are public, with their own sign-in. A customer only ever gets
 * their own requests, and never the team's notes.
 */
import {
  CustomerMessageRequest,
  LinkRequest,
  SUPPORT_COOKIE,
  VerifyLinkRequest,
  type Attachment,
  type AttachmentResponse,
  type Contact,
  type Conversation,
  type SupportConfig,
  type SupportHome,
  type SupportRequest,
  type SupportThread,
} from "@kaisha/protocol";
import { Hono, type Context } from "hono";
import type { z } from "zod";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { supportTeam } from "../agents";
import { hashToken, listUsers } from "../auth";
import { transaction, type Db } from "../db";
import { getFile, receiveFile, serveFile, toAttachment, unattachable, uploadedSince, type FileDeps } from "../files";
import { HttpError, parseBody } from "../http";
import { newId, newToken } from "../id";
import {
  addSupportMessage,
  contactByEmail,
  conversationsOf,
  getCompany,
  getContact,
  getConversation,
  getSupportMessage,
  previewOf,
  subjectOf,
  supportMessageByClientId,
  supportMessages,
  textOf,
} from "./store";
import { portalUrl, type SupportDeps } from "./team";

const LINK_TTL_MS = 15 * 60_000;
const MAX_LINKS_PER_WINDOW = 5;
const SESSION_TTL_MS = 90 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_UPLOADED_PER_DAY = 1024 ** 3;
const COOKIE_PATH = "/api/support";

const toRequest = ({ id, subject, status, preview, at, waiting }: Conversation): SupportRequest => ({
  id,
  subject,
  status,
  preview,
  at,
  waiting,
});

/** Without the transcript: it's for the team, and gets things wrong. */
const forCustomer = (a: Attachment): Attachment => ({ ...a, transcript: null, state: a.state === "processing" ? "processing" : "ready" });

function threadFor(db: Db, conversation: Conversation, contact: Contact): SupportThread {
  const names = new Map(listUsers(db).map((u) => [u.id, u.name]));
  return {
    request: toRequest(conversation),
    messages: supportMessages(db, conversation.id)
      .filter((m) => m.kind !== "note")
      .map((m) => {
        const mine = m.kind === "customer";
        const author = mine ? contact.name : (names.get(m.authorId) ?? "Support");
        const attachments = m.attachments.map(forCustomer);
        return { id: m.id, mine, author, clientId: mine ? m.clientId : "", body: m.body, attachments, createdAt: m.createdAt };
      }),
  };
}

export function portalRoutes({ db, live, notify, sendMail, appUrl, support, filesDir, work }: SupportDeps & FileDeps) {
  function signedIn(c: Context): Contact {
    const token = getCookie(c, SUPPORT_COOKIE);
    const session =
      token &&
      (db
        .prepare("SELECT contact_id FROM contact_sessions WHERE token_hash = ? AND created_at > ?")
        .get(hashToken(token), Date.now() - SESSION_TTL_MS) as { contact_id: string } | undefined);
    const contact = session ? getContact(db, session.contact_id) : null;
    if (!contact?.canSignIn) throw new HttpError(401, "Not signed in");
    return contact;
  }

  /** Someone else's request looks the same as one that doesn't exist. */
  function ownConversation(c: Context, contact: Contact): Conversation {
    const conversation = getConversation(db, c.req.param("id") ?? "");
    if (conversation?.contactId !== contact.id) throw new HttpError(404, "Request not found");
    return conversation;
  }

  function post(contact: Contact, conversation: Conversation, req: z.infer<typeof CustomerMessageRequest>): void {
    if (unattachable(db, req.attachmentIds, contact.id).length) throw new HttpError(400, "A file is missing. Try adding it again.");
    const userIds = supportTeam(db);
    const title = `${contact.name}, ${getCompany(db, contact.companyId)!.name}`;
    const { message, recorded } = transaction(db, () =>
      addSupportMessage(db, conversation, { ...req, kind: "customer", authorId: contact.id, draftedBy: null }, { userIds, title }),
    );
    recorded.forEach((r) => live.broadcast(r));
    notify(userIds, { title, body: previewOf(textOf(message)), url: `/#/support/${conversation.id}`, tag: conversation.id });
  }

  return new Hono()
    .get("/config", (c) => c.json<SupportConfig>(support))

    .post("/link", async (c) => {
      const { email } = await parseBody(c, LinkRequest);
      db.prepare("DELETE FROM contact_links WHERE created_at < ?").run(Date.now() - LINK_TTL_MS);
      const contact = contactByEmail(db, email);
      if (contact?.canSignIn) {
        const { n } = db.prepare("SELECT COUNT(*) AS n FROM contact_links WHERE contact_id = ?").get(contact.id) as {
          n: number;
        };
        if (n < MAX_LINKS_PER_WINDOW) {
          const token = newToken();
          db.prepare("INSERT INTO contact_links (token_hash, contact_id, created_at) VALUES (?, ?, ?)").run(
            hashToken(token),
            contact.id,
            Date.now(),
          );
          // Not awaited: response time must not reveal who is a customer.
          sendMail({
            to: contact.email,
            fromName: support.name,
            subject: `Sign in to ${support.name}`,
            text: `Open this link to sign in. It works once and expires in 15 minutes.\n\n${portalUrl(appUrl, `#/signin/${token}`)}\n\nIf you didn't ask for this, ignore this email.`,
          }).catch((err: unknown) => console.error("Could not send support sign-in email:", err));
        }
      }
      return c.json({ ok: true });
    })

    .post("/verify", async (c) => {
      const { token } = await parseBody(c, VerifyLinkRequest);
      const link = db
        .prepare("DELETE FROM contact_links WHERE token_hash = ? RETURNING contact_id, created_at")
        .get(hashToken(token)) as { contact_id: string; created_at: number } | undefined;
      const contact = link && link.created_at >= Date.now() - LINK_TTL_MS ? getContact(db, link.contact_id) : null;
      if (!contact?.canSignIn) {
        throw new HttpError(400, "This link has expired or was already used. Request a new one.");
      }
      const session = newToken();
      db.prepare("INSERT INTO contact_sessions (token_hash, contact_id, created_at) VALUES (?, ?, ?)").run(
        hashToken(session),
        contact.id,
        Date.now(),
      );
      setCookie(c, SUPPORT_COOKIE, session, {
        httpOnly: true,
        sameSite: "Lax",
        secure: appUrl.startsWith("https:"),
        path: COOKIE_PATH,
        maxAge: SESSION_TTL_MS / 1000,
      });
      return c.json({ ok: true });
    })

    .post("/logout", (c) => {
      const token = getCookie(c, SUPPORT_COOKIE);
      if (token) db.prepare("DELETE FROM contact_sessions WHERE token_hash = ?").run(hashToken(token));
      deleteCookie(c, SUPPORT_COOKIE, { path: COOKIE_PATH });
      return c.json({ ok: true });
    })

    .get("/requests", (c) => {
      const contact = signedIn(c);
      return c.json<SupportHome>({ name: contact.name, requests: conversationsOf(db, contact.id).map(toRequest) });
    })

    .post("/requests", async (c) => {
      const contact = signedIn(c);
      const req = await parseBody(c, CustomerMessageRequest);
      // Retried sends return the request they already made.
      const sent = supportMessageByClientId(db, contact.id, req.clientId);
      const now = Date.now();
      const id = sent?.conversationId ?? newId();
      if (!sent) {
        post(
          contact,
          {
            id,
            version: 0,
            contactId: contact.id,
            subject: subjectOf(req.body), // or its first file's name
            status: "open",
            preview: "",
            at: now,
            waiting: true,
            createdAt: now,
            draft: null,
          },
          req,
        );
      }
      return c.json(threadFor(db, getConversation(db, id)!, contact), 201);
    })

    .post("/files", async (c) => {
      const contact = signedIn(c);
      if (uploadedSince(db, contact.id, Date.now() - DAY_MS) > MAX_UPLOADED_PER_DAY) {
        throw new HttpError(429, "That's a lot of files for one day. Try again tomorrow.");
      }
      const file = await receiveFile(c, { db, filesDir, work }, contact.id);
      return c.json<z.infer<typeof AttachmentResponse>>({ attachment: forCustomer(toAttachment(file)) }, 201);
    })

    .get("/files/:id", (c) => {
      const contact = signedIn(c);
      const file = getFile(db, c.req.param("id"));
      const message = file?.sentIn?.kind === "support" ? getSupportMessage(db, file.sentIn.messageId) : null;
      const isTheirs = message
        ? message.kind !== "note" && getConversation(db, message.conversationId)?.contactId === contact.id
        : file?.sentIn === null && file.uploaderId === contact.id;
      if (!file || !isTheirs) throw new HttpError(404, "File not found");
      return serveFile(c, file, filesDir);
    })

    .get("/requests/:id", (c) => {
      const contact = signedIn(c);
      return c.json(threadFor(db, ownConversation(c, contact), contact));
    })

    .post("/requests/:id/messages", async (c) => {
      const contact = signedIn(c);
      const req = await parseBody(c, CustomerMessageRequest);
      const conversation = ownConversation(c, contact);
      if (!supportMessageByClientId(db, contact.id, req.clientId)) post(contact, conversation, req);
      return c.json(threadFor(db, getConversation(db, conversation.id)!, contact), 201);
    });
}
