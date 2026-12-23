/** Mentions slice: where an issue, a customer or a resource is named. */
import { ISSUE_PREFIX, issuesNamedIn, refTo, type Ref, type MentionsResponse, type NamedIn } from "@kaisha/protocol";
import { Hono } from "hono";
import type { z } from "zod";
import type { AuthedEnv } from "./auth";
import { messagesContaining } from "./chat";
import type { Db } from "./db";
import { HttpError } from "./http";
import { issueByNumber, listIssues } from "./issues";
import { getResource, listResources } from "./resources";
import { getCompany, getContact, getConversation, notesContaining, supportSnapshot } from "./support";

const MAX_MENTIONS = 50;

const writtenAt = (m: NamedIn): number => {
  switch (m.kind) {
    case "message":
      return m.message.createdAt;
    case "issue":
      return m.issue.createdAt;
    case "note":
      return m.note.createdAt;
    case "resource":
      return m.resource.updatedAt;
  }
};

export function mentionRoutes({ db }: { db: Db }) {
  /** What was asked for, and for a company everyone there and all they asked. */
  function family({ kind, id }: Ref): readonly Ref[] {
    const found = { company: getCompany, person: getContact, request: getConversation, resource: getResource }[kind](db, id);
    if (!found) throw new HttpError(404, kind === "resource" ? "Resource not found" : "Customer not found");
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
    const named = /^(company|person|request|resource):([a-z0-9]+)$/.exec(of);
    const ref = named && { kind: named[1] as Ref["kind"], id: named[2]! };
    if (!number && !ref) throw new HttpError(400, `Pass ?of=${ISSUE_PREFIX}-1, or company:, person:, request: or resource: and its id`);
    if (ref && ref.kind !== "resource" && !hasSupport) throw new HttpError(403, "You don't have access to customers. Your person can turn it on in Kaisha's settings.");
    const subject = number ? issueByNumber(db, number) : null;
    if (number && !subject) throw new HttpError(404, "Issue not found");

    const parts = ref ? family(ref).map(refTo) : [`${ISSUE_PREFIX}-${number}`];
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
      ...listResources(db)
        .filter((r) => r.id !== ref?.id && isNamed(r.body))
        .map((resource) => ({ kind: "resource" as const, resource })),
    ];
    return c.json<z.infer<typeof MentionsResponse>>({ mentions: mentions.sort((a, b) => writtenAt(b) - writtenAt(a)).slice(0, MAX_MENTIONS) });
  });
}
