/** Customers and their support conversations, as stored. */
import type { Company, Contact, Conversation, Draft, SupportMessage } from "@kaisha/protocol";
import type { Db } from "../db";
import { newId } from "../id";
import { deliver, itemAbout, setItemState } from "../inbox";
import { recordEvent, type Recorded } from "../sync";

// --- Pure rules ---

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A request is named after how it starts. */
export const subjectOf = (body: string): string => shorten(body.trim().split("\n")[0]!.trim(), 100);

export const previewOf = (body: string): string => shorten(body.replace(/\s+/g, " ").trim(), 200);

/** The conversation after a message. Notes leave no trace, since customers see these fields. */
export function withMessage(c: Conversation, m: Pick<SupportMessage, "kind" | "body" | "createdAt">): Conversation {
  if (m.kind === "note") return c;
  // Any answer settles what a draft was for. A customer's message leaves it, for a person to judge.
  const fromCustomer = m.kind === "customer";
  return {
    ...c,
    version: c.version + 1,
    preview: previewOf(m.body),
    at: m.createdAt,
    waiting: fromCustomer,
    status: fromCustomer ? "open" : c.status,
    draft: fromCustomer ? c.draft : null,
  };
}

// --- Queries ---

type ContactRow = { id: string; version: number; company_id: string; name: string; email: string; can_sign_in: number };
const toContact = (r: ContactRow): Contact => ({
  id: r.id,
  version: r.version,
  companyId: r.company_id,
  name: r.name,
  email: r.email,
  canSignIn: r.can_sign_in === 1,
});

type ConversationRow = Omit<Conversation, "contactId" | "waiting" | "createdAt" | "draft"> & {
  contact_id: string;
  waiting: number;
  created_at: number;
  draft: string | null;
};
const toConversation = (r: ConversationRow): Conversation => ({
  id: r.id,
  version: r.version,
  contactId: r.contact_id,
  subject: r.subject,
  status: r.status,
  preview: r.preview,
  at: r.at,
  waiting: r.waiting === 1,
  createdAt: r.created_at,
  draft: r.draft ? (JSON.parse(r.draft) as Draft) : null,
});

type MessageRow = {
  id: string;
  conversation_id: string;
  kind: SupportMessage["kind"];
  author_id: string;
  client_id: string;
  body: string;
  created_at: number;
  drafted_by: string | null;
};
const toMessage = (r: MessageRow): SupportMessage => ({
  id: r.id,
  conversationId: r.conversation_id,
  kind: r.kind,
  authorId: r.author_id,
  clientId: r.client_id,
  body: r.body,
  createdAt: r.created_at,
  draftedBy: r.drafted_by,
});

export function supportSnapshot(db: Db) {
  return {
    companies: (db.prepare("SELECT id, version, name FROM companies").all() as Company[]).map((c) => ({ ...c })),
    contacts: (db.prepare("SELECT * FROM contacts").all() as ContactRow[]).map(toContact),
    conversations: (db.prepare("SELECT * FROM conversations").all() as ConversationRow[]).map(toConversation),
  };
}

export function getCompany(db: Db, id: string): Company | null {
  const row = db.prepare("SELECT id, version, name FROM companies WHERE id = ?").get(id) as Company | undefined;
  return row ? { ...row } : null;
}

export function companyByName(db: Db, name: string): Company | null {
  const row = db.prepare("SELECT id, version, name FROM companies WHERE name = ?").get(name) as Company | undefined;
  return row ? { ...row } : null;
}

export function getContact(db: Db, id: string): Contact | null {
  const row = db.prepare("SELECT * FROM contacts WHERE id = ?").get(id) as ContactRow | undefined;
  return row ? toContact(row) : null;
}

export function contactByEmail(db: Db, email: string): Contact | null {
  const row = db.prepare("SELECT * FROM contacts WHERE email = ?").get(email) as ContactRow | undefined;
  return row ? toContact(row) : null;
}

export function getConversation(db: Db, id: string): Conversation | null {
  const row = db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined;
  return row ? toConversation(row) : null;
}

export function conversationsOf(db: Db, contactId: string): Conversation[] {
  const rows = db.prepare("SELECT * FROM conversations WHERE contact_id = ? ORDER BY at DESC").all(contactId);
  return (rows as ConversationRow[]).map(toConversation);
}

export function supportMessages(db: Db, conversationId: string): SupportMessage[] {
  const rows = db.prepare("SELECT * FROM support_messages WHERE conversation_id = ? ORDER BY id").all(conversationId);
  return (rows as MessageRow[]).map(toMessage);
}

export function supportMessageByClientId(db: Db, authorId: string, clientId: string): SupportMessage | null {
  const row = db.prepare("SELECT * FROM support_messages WHERE author_id = ? AND client_id = ?").get(authorId, clientId);
  return row ? toMessage(row as MessageRow) : null;
}

// --- Writes. Call inside a transaction, then broadcast what they return after commit. ---

export function saveCompany(db: Db, company: Company): Recorded {
  db.prepare(
    `INSERT INTO companies (id, version, name) VALUES (?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET version = excluded.version, name = excluded.name`,
  ).run(company.id, company.version, company.name);
  return recordEvent(db, { type: "company.saved", company });
}

export function saveContact(db: Db, contact: Contact): Recorded {
  db.prepare(
    `INSERT INTO contacts (id, version, company_id, name, email, can_sign_in) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET version = excluded.version, name = excluded.name,
       email = excluded.email, can_sign_in = excluded.can_sign_in`,
  ).run(contact.id, contact.version, contact.companyId, contact.name, contact.email, contact.canSignIn ? 1 : 0);
  return recordEvent(db, { type: "contact.saved", contact });
}

/** Signs a contact out everywhere, and cancels links they haven't used. */
export function endContactAccess(db: Db, contactId: string): void {
  db.prepare("DELETE FROM contact_sessions WHERE contact_id = ?").run(contactId);
  db.prepare("DELETE FROM contact_links WHERE contact_id = ?").run(contactId);
}

export function saveConversation(db: Db, c: Conversation): Recorded {
  db.prepare(
    `INSERT INTO conversations (id, version, contact_id, subject, status, preview, at, waiting, created_at, draft)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET version = excluded.version, status = excluded.status,
       preview = excluded.preview, at = excluded.at, waiting = excluded.waiting, draft = excluded.draft`,
  ).run(c.id, c.version, c.contactId, c.subject, c.status, c.preview, c.at, c.waiting ? 1 : 0, c.createdAt, c.draft && JSON.stringify(c.draft));
  return recordEvent(db, { type: "conversation.saved", conversation: c });
}

type Tell = Readonly<{ userIds: readonly string[]; title: string }>;

/** Adds a message, and puts it in the inbox of everyone in `tell`. */
export function addSupportMessage(
  db: Db,
  before: Conversation,
  input: Pick<SupportMessage, "kind" | "authorId" | "clientId" | "body" | "draftedBy">,
  tell: Tell,
) {
  const message: SupportMessage = { ...input, id: newId(), conversationId: before.id, createdAt: Date.now() };
  const conversation = withMessage(before, message);
  const recorded: Recorded[] = conversation === before ? [] : [saveConversation(db, conversation)];
  db.prepare(
    `INSERT INTO support_messages (id, conversation_id, kind, author_id, client_id, body, created_at, drafted_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    message.id,
    message.conversationId,
    message.kind,
    message.authorId,
    message.clientId,
    message.body,
    message.createdAt,
    message.draftedBy,
  );
  recorded.push(recordEvent(db, { type: "support.message", message }));
  return { message, recorded: [...recorded, ...tellAbout(db, before.id, tell, message.body)] };
}

/** Puts a conversation in people's inboxes. */
export function tellAbout(db: Db, conversationId: string, tell: Tell, body: string): Recorded[] {
  const cause = { kind: "support" as const, conversationId, title: tell.title, preview: previewOf(body) };
  return tell.userIds.map((userId) => deliver(db, { userId, subject: subjectKey(conversationId), about: { cause } }));
}

const subjectKey = (conversationId: string) => `support:${conversationId}`;

/** Takes a conversation out of these people's inboxes, until something new happens in it. */
export function finishFor(db: Db, userIds: readonly string[], conversationId: string): Recorded[] {
  return userIds.flatMap((userId) => {
    const item = itemAbout(db, userId, subjectKey(conversationId));
    return item && item.state !== "done" ? [setItemState(db, userId, item, "done").recorded] : [];
  });
}
