/** What the customers and resources in text are called, for where it can't link to them. */
import { refName, replaceRefs, unnamed, type Ref } from "@kaisha/protocol";
import type { Db } from "./db";
import { getResource, listResources } from "./resources";
import { getCompany, getContact, getConversation, supportSnapshot } from "./support";

const nameOf = (db: Db, ref: Ref): string | null =>
  refName(ref, {
    company: (id) => getCompany(db, id),
    contact: (id) => getContact(db, id),
    conversation: (id) => getConversation(db, id),
    resource: (id) => getResource(db, id),
  });

/** Only for people, since agents may not know who the customers are. */
export const withNames = (db: Db, text: string): string => replaceRefs(text, (ref) => nameOf(db, ref) ?? unnamed(ref));

/** Ids of what has a word in its name that starts like this, to find text that names it. */
export function idsNamed(db: Db, start: string, withCustomers: boolean): readonly string[] {
  const { companies, contacts, conversations } = withCustomers ? supportSnapshot(db) : { companies: [], contacts: [], conversations: [] };
  const all: Readonly<Record<Ref["kind"], readonly { id: string }[]>> = { company: companies, person: contacts, request: conversations, resource: listResources(db) };
  const wanted = start.toLowerCase();
  const isNamed = (ref: Ref) => (nameOf(db, ref)?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).some((word) => word.startsWith(wanted));
  return Object.entries(all).flatMap(([kind, items]) => items.filter(({ id }) => isNamed({ kind: kind as Ref["kind"], id })).map(({ id }) => id));
}
