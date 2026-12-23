/** Mentions slice: where an issue or a customer is named. */
import { ISSUE_PREFIX, issuesNamedIn, refTo, type CustomerRef, type MentionsResponse, type NamedIn } from "@kaisha/protocol";
import { Hono } from "hono";
import type { z } from "zod";
import type { AuthedEnv } from "./auth";
import { messagesContaining } from "./chat";
import type { Db } from "./db";
import { HttpError } from "./http";
import { issueByNumber, listIssues } from "./issues";
import { getCompany, getContact, getConversation, notesContaining, supportSnapshot } from "./support";

const MAX_MENTIONS = 50;

const writtenAt = (m: NamedIn): number => (m.kind === "message" ? m.message : m.kind === "issue" ? m.issue : m.note).createdAt;

export function mentionRoutes({ db }: { db: Db }) {
  /** The customer, and for a company everyone there and all they asked. */
  function family({ kind, id }: CustomerRef): readonly CustomerRef[] {
    const found = { company: getCompany, person: getContact, request: getConversation }[kind](db, id);
    if (!found) throw new HttpError(404, "Customer not found");
    if (kind !== "company") return [{ kind, id }];
    const { contacts, conversations } = supportSnapshot(db);
    const people = contacts.filter((c) => c.companyId === id).map((c) => c.id);
    return [
      { kind, id },
      ...people.map((person) => ({ kind: "person" as const, id: person })),
      ...conversations.filter((c) => people.includes(c.contactId)).map((c) => ({ kind: "request" as const, id: c.id })),
    ];
  }

  return new Hono<AuthedEnv>().get("/", (c) => {
    const of = c.req.query("of") ?? "";
    const hasSupport = c.get("support") !== "none";
    const number = Number(new RegExp(`^${ISSUE_PREFIX}-(\\d+)$`, "i").exec(of)?.[1]);
    const customer = /^(company|person|request):([a-z0-9]+)$/.exec(of);
    if (!number && !customer) throw new HttpError(400, `Pass ?of=${ISSUE_PREFIX}-1, or company:, person: or request: and its id`);
    if (customer && !hasSupport) throw new HttpError(403, "You don't have access to customers. Your person can turn it on in Kaisha's settings.");
    const subject = number ? issueByNumber(db, number) : null;
    if (number && !subject) throw new HttpError(404, "Issue not found");

    const parts = customer ? family({ kind: customer[1] as CustomerRef["kind"], id: customer[2]! }).map(refTo) : [`${ISSUE_PREFIX}-${number}`];
    // KAI-1 is in KAI-12 too.
    const isNamed = (text: string) => (number ? issuesNamedIn(text).includes(number) : parts.some((p) => text.includes(p)));
    const mentions: NamedIn[] = [
      ...messagesContaining(db, c.get("user").id, parts)
        .filter((m) => m.channelId !== subject?.channelId && isNamed(m.body))
        .map((message) => ({ kind: "message" as const, message })),
      ...listIssues(db)
        .filter((i) => i.id !== subject?.id && isNamed(i.description))
        .map((issue) => ({ kind: "issue" as const, issue })),
      ...(hasSupport ? notesContaining(db, parts).filter((n) => isNamed(n.body) && of !== `request:${n.conversationId}`) : []).map((note) => ({ kind: "note" as const, note })),
    ];
    return c.json<z.infer<typeof MentionsResponse>>({ mentions: mentions.sort((a, b) => writtenAt(b) - writtenAt(a)).slice(0, MAX_MENTIONS) });
  });
}
