/** Support slice, the team's side: customers, and answering them. */
import {
  AddCustomerRequest,
  AnswerRequest,
  DraftRequest,
  UpdateCompanyRequest,
  UpdateContactRequest,
  UpdateConversationRequest,
  namesCustomer,
  type Company,
  type Contact,
  type Conversation,
  type SupportConfig,
  type SupportMessage,
} from "@kaisha/protocol";
import { Hono, type Context } from "hono";
import { supportTeam } from "../agents";
import { activeUsers, type AuthedEnv } from "../auth";
import { transaction, type Db } from "../db";
import { getFile, removeFromDisk, unattachable } from "../files";
import { HttpError, parseBody } from "../http";
import { newId } from "../id";
import type { SendMail } from "../mail";
import type { Notify } from "../push";
import type { Broadcaster, Recorded } from "../sync";
import {
  addSupportMessage,
  changeSupportMessage,
  companyByName,
  contactByEmail,
  endContactAccess,
  finishFor,
  getCompany,
  getContact,
  getConversation,
  getSupportMessage,
  previewOf,
  saveCompany,
  saveContact,
  saveConversation,
  scrubFiles,
  supportMessageByClientId,
  supportMessages,
  tellAbout,
  textOf,
  withCustomerNames,
} from "./store";

export interface SupportDeps {
  db: Db;
  live: Broadcaster;
  notify: Notify;
  sendMail: SendMail;
  appUrl: string;
  support: SupportConfig;
  filesDir: string;
}

/** Files aren't emailed: they can be big, and only the page can tell who's looking. */
const filesNote = ({ attachments }: SupportMessage): string =>
  attachments.length ? `${attachments.length === 1 ? "There's a file" : `There are ${attachments.length} files`} with this. Open the conversation to see ${attachments.length === 1 ? "it" : "them"}.` : "";

export const portalUrl = (appUrl: string, path = ""): string => `${appUrl}/support/${path}`;

export function supportRoutes({ db, live, notify, sendMail, appUrl, support, filesDir }: SupportDeps) {
  const announce = (recorded: readonly Recorded[]) => recorded.forEach((r) => live.broadcast(r));

  function need<T>(found: T | null, what: string): T {
    if (!found) throw new HttpError(404, `${what} not found`);
    return found;
  }

  function checkEmailFree(email: string, contactId: string | null): void {
    const holder = contactByEmail(db, email);
    if (holder && holder.id !== contactId) throw new HttpError(409, `${holder.name} already has that email address`);
  }

  /**
   * For whatever reaches a customer or decides who they are. An agent that only drafts reads what
   * customers write, so nothing they can talk it into may have an effect outside the team.
   */
  function mustAnswer(c: Context<AuthedEnv>, instead: string): void {
    if (c.get("support") !== "answer") throw new HttpError(403, `You can only draft for customers. ${instead}`);
  }

  /** They'd see an id, and it's for the team to know who else is a customer. */
  function mustReadWell(reply: string): void {
    if (namesCustomer(reply)) throw new HttpError(400, "The customer would see <company:…>, <person:…> or <request:…> as it is. Write what they should read instead.");
  }

  return new Hono<AuthedEnv>()
    .use(async (c, next) => {
      if (c.get("support") === "none") {
        throw new HttpError(403, "You don't have access to customers. Your person can turn it on in Kaisha's settings.");
      }
      await next();
    })
    .post("/", async (c) => {
      const req = await parseBody(c, AddCustomerRequest);
      checkEmailFree(req.email, null);
      const known = companyByName(db, req.company);
      const company: Company = known ?? { id: newId(), version: 1, name: req.company };
      const { name, email } = req;
      const contact: Contact = { id: newId(), version: 1, companyId: company.id, name, email, canSignIn: true };
      announce(transaction(db, () => [...(known ? [] : [saveCompany(db, company)]), saveContact(db, contact)]));
      return c.json({ company, contact }, 201);
    })

    .patch("/companies/:id", async (c) => {
      const { name } = await parseBody(c, UpdateCompanyRequest);
      const before = need(getCompany(db, c.req.param("id")), "Company");
      const holder = companyByName(db, name);
      if (holder && holder.id !== before.id) throw new HttpError(409, `There's already a company called ${holder.name}`);
      const company: Company = { ...before, name, version: before.version + 1 };
      announce([transaction(db, () => saveCompany(db, company))]);
      return c.json({ company });
    })

    .patch("/contacts/:id", async (c) => {
      mustAnswer(c, "Ask a person to change this.");
      const patch = await parseBody(c, UpdateContactRequest);
      const before = need(getContact(db, c.req.param("id")), "Person");
      const contact: Contact = { ...before, ...patch, version: before.version + 1 };
      checkEmailFree(contact.email, contact.id);
      const recorded = transaction(db, () => {
        // Whoever has the old address must not stay signed in.
        if (contact.email !== before.email || !contact.canSignIn) endContactAccess(db, contact.id);
        return saveContact(db, contact);
      });
      announce([recorded]);
      return c.json({ contact });
    })

    .post("/contacts/:id/invite", async (c) => {
      mustAnswer(c, "Ask a person to send the invite.");
      const contact = need(getContact(db, c.req.param("id")), "Person");
      if (!contact.canSignIn) throw new HttpError(400, `${contact.name} can't sign in. Turn that on first.`);
      await sendMail({
        to: contact.email,
        fromName: support.name,
        subject: `Getting help from ${support.name}`,
        text: `Hi ${contact.name},\n\nYou can ask us for help, and follow what you've asked, here:\n\n${portalUrl(appUrl)}\n\nSign in with this email address (${contact.email}). There's no password: we'll email you a link.`,
      }).catch((err: unknown) => {
        console.error("Could not send invite:", err);
        throw new HttpError(502, "The email couldn't be sent. Try again in a minute.");
      });
      return c.json({ ok: true });
    })

    .get("/conversations/:id/messages", (c) => {
      const { id } = need(getConversation(db, c.req.param("id")), "Conversation");
      return c.json({ messages: supportMessages(db, id) });
    })

    .post("/conversations/:id/messages", async (c) => {
      const req = await parseBody(c, AnswerRequest);
      const me = c.get("user");
      // Retried sends return the original instead of answering, and emailing, twice.
      const existing = supportMessageByClientId(db, me.id, req.clientId);
      if (existing) return c.json({ message: existing });

      const conversation = need(getConversation(db, c.req.param("id")), "Conversation");
      const contact = getContact(db, conversation.contactId)!;
      const isNote = req.kind === "note";
      if (!isNote) mustAnswer(c, "PUT your reply to this conversation's /draft and a person will send it.");
      if (!isNote) mustReadWell(req.body);
      if (unattachable(db, req.attachmentIds, me.id).length) throw new HttpError(400, "A file is missing. Try adding it again.");
      const { draft } = conversation;
      // Two people pressing Send on the same draft must not answer the customer twice.
      if (req.fromDraft && !draft) throw new HttpError(409, "Someone already sent or discarded this draft");
      const title = `${me.name} left a note on ${contact.name}'s request`;
      const others = isNote ? supportTeam(db).filter((id) => id !== me.id) : [];
      const { message, recorded } = transaction(db, () => {
        const { kind, clientId, body, attachmentIds, fromDraft } = req;
        const input = { kind, clientId, body, attachmentIds, authorId: me.id, draftedBy: fromDraft ? draft!.authorId : null };
        const added = addSupportMessage(db, conversation, input, { userIds: others, title });
        // Whoever answers has dealt with it, and a draft was everyone's to send. The customer writing back brings it up again.
        const finished = isNote ? [] : finishFor(db, draft ? supportTeam(db) : [me.id], conversation.id);
        return { message: added.message, recorded: [...added.recorded, ...finished] };
      });
      announce(recorded);
      if (isNote) {
        const tag = conversation.id;
        notify(others, { title, body: previewOf(withCustomerNames(db, textOf(message))), url: `/#/support/${conversation.id}`, tag });
      } else if (contact.canSignIn) {
        sendMail({
          to: contact.email,
          fromName: support.name,
          subject: `Re: ${conversation.subject}`,
          text: `${me.name} replied:\n\n${[req.body, filesNote(message)].filter(Boolean).join("\n\n")}\n\n--\nAnswer or see the whole conversation:\n${portalUrl(appUrl, `#/r/${conversation.id}`)}`,
        }).catch((err: unknown) => console.error("Could not email a support reply:", err));
      }
      return c.json({ message }, 201);
    })

    /** For what a customer shouldn't have sent, like a patient's details. */
    .delete("/files/:id", (c) => {
      mustAnswer(c, "Ask a person to delete the file.");
      const file = getFile(db, c.req.param("id"));
      const messageId = file?.sentIn?.kind === "support" ? file.sentIn.messageId : null;
      if (!file || !messageId) throw new HttpError(404, "File not found");
      const message = changeSupportMessage(db, live, messageId, () => {
        db.prepare("DELETE FROM files WHERE id = ?").run(file.id);
        scrubFiles(db, getSupportMessage(db, messageId)!);
      });
      removeFromDisk(filesDir, [file.id]);
      return c.json({ message });
    })

    .put("/conversations/:id/draft", async (c) => {
      const { body } = await parseBody(c, DraftRequest);
      mustReadWell(body);
      const me = c.get("user");
      const before = need(getConversation(db, c.req.param("id")), "Conversation");
      if (before.status === "closed") throw new HttpError(400, "This request is closed. Reopen it first.");
      const draft = { authorId: me.id, body, createdAt: Date.now() };
      const conversation: Conversation = { ...before, draft, version: before.version + 1 };
      const contact = getContact(db, before.contactId)!;
      const people = activeUsers(db).filter((u) => u.agentOf === null && u.id !== me.id).map((u) => u.id);
      const title = `Send ${me.name}'s reply to ${contact.name}?`;
      announce(transaction(db, () => [saveConversation(db, conversation), ...tellAbout(db, before.id, { userIds: people, title }, body)]));
      notify(people, { title, body: previewOf(body), url: `/#/support/${before.id}`, tag: before.id });
      return c.json({ conversation });
    })

    .delete("/conversations/:id/draft", (c) => {
      const before = need(getConversation(db, c.req.param("id")), "Conversation");
      if (!before.draft) return c.json({ conversation: before });
      const conversation: Conversation = { ...before, draft: null, version: before.version + 1 };
      announce([transaction(db, () => saveConversation(db, conversation))]);
      return c.json({ conversation });
    })

    .patch("/conversations/:id", async (c) => {
      const { status } = await parseBody(c, UpdateConversationRequest);
      const before = need(getConversation(db, c.req.param("id")), "Conversation");
      if (before.status === status) return c.json({ conversation: before });
      const draft = status === "closed" ? null : before.draft;
      const conversation: Conversation = { ...before, status, draft, version: before.version + 1 };
      announce(
        transaction(db, () => [
          saveConversation(db, conversation),
          // A closed request needs nobody.
          ...(status === "closed" ? finishFor(db, supportTeam(db), conversation.id) : []),
        ]),
      );
      return c.json({ conversation });
    });
}
