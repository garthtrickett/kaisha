/** Pure: naming people, issues and customers while writing. */
import { selectConversations, selectCustomerName, selectIssues, selectTeam, type State } from "@kaisha/client";
import { ISSUE_PREFIX, refTo, replaceCustomers, type CustomerRef, type Issue } from "@kaisha/protocol";

/** What's being typed after an @ just before the cursor, if anything. Names of customers can have spaces. */
export const mentionBeingTyped = (text: string, cursor: number): string | null =>
  /(?:^|[\s(])@((?:[^\s@](?:[^\n@]{0,60}[^\s@])?)?)$/u.exec(text.slice(0, cursor))?.[1] ?? null;

export function completeMention(text: string, cursor: number, insert: string): { text: string; cursor: number } {
  const start = text.slice(0, cursor).lastIndexOf("@");
  const before = `${text.slice(0, start)}${insert} `;
  return { text: before + text.slice(cursor), cursor: before.length };
}

/** A customer as it reads while writing, and as it's kept. */
export type Label = Readonly<{ name: string; ref: CustomerRef; detail: string }>;

const byId = <T extends { id: string }>(items: Readonly<Record<string, T>>): readonly T[] =>
  Object.values(items).sort((a, b) => (a.id < b.id ? -1 : 1));

/** Every customer under a name of its own: a second Jo is "Jo (Acme) (2)". The oldest comes first, so names stay put. */
export function customerLabels(s: State): readonly Label[] {
  const refs: readonly (readonly [CustomerRef, string])[] = [
    ...byId(s.companies).map((c) => [{ kind: "company", id: c.id }, "Company"] as const),
    ...byId(s.contacts).map((c) => [{ kind: "person", id: c.id }, "Customer"] as const),
    ...byId(s.conversations).map((c) => [{ kind: "request", id: c.id }, `Request, ${s.contacts[c.contactId]?.name}`] as const),
  ];
  const taken = new Set(Object.values(s.users).map((u) => u.name.toLowerCase()));
  return refs.flatMap(([ref, detail]) => {
    const plain = selectCustomerName(s, ref);
    if (!plain) return [];
    let name = plain;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${plain} (${n})`;
    taken.add(name.toLowerCase());
    return [{ name, ref, detail }];
  });
}

/** Text as it's kept, as someone should see it while changing it. */
export function toTyped(s: State, stored: string): string {
  const names = new Map(customerLabels(s).map((l) => [refTo(l.ref), l.name]));
  return replaceCustomers(stored, (ref) => (names.has(refTo(ref)) ? `@${names.get(refTo(ref))}` : refTo(ref)));
}

const CODE = "```[\\s\\S]+?```|`[^`\\n]+`";
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** The way back. The longest name wins, so "@Acme North" isn't "@Acme" followed by a word. */
export function toStored(s: State, typed: string): string {
  const labels = typed.includes("@") ? customerLabels(s).filter((l) => typed.includes(`@${l.name}`)) : [];
  if (!labels.length) return typed;
  const refs = new Map(labels.map((l) => [l.name, refTo(l.ref)]));
  const names = [...refs.keys()].sort((a, b) => b.length - a.length).map(escaped);
  const pattern = new RegExp(`${CODE}|(?<![\\p{L}\\p{N}._-])@(?<name>${names.join("|")})(?![\\p{L}\\p{N}_-])`, "gu");
  return typed.replace(pattern, (found, name?: string) => (name === undefined ? found : refs.get(name)!));
}

/** Text for where nothing can be linked. */
export const readable = (s: State, stored: string): string => replaceCustomers(stored, (ref) => selectCustomerName(s, ref) ?? "a customer");

export type Suggestion = Readonly<{ key: string; name: string; detail: string; insert: string }>;

const isOpen = (i: Issue): boolean => i.status !== "done" && i.status !== "canceled";

/** Everyone and everything that what's typed could be the start of. A second word only continues a name from its start. */
export function suggestionsFor(s: State, typed: string): readonly Suggestion[] {
  const wanted = typed.toLowerCase();
  const starts = (name: string) => name.toLowerCase().startsWith(wanted);
  const fits = (name: string) => starts(name) || (!/\s/.test(wanted) && name.split(/[^\p{L}\p{N}]+/u).some(starts));
  const best = <T>(items: readonly T[], nameOf: (item: T) => string, max: number) =>
    items.filter((i) => fits(nameOf(i))).sort((a, b) => Number(starts(nameOf(b))) - Number(starts(nameOf(a)))).slice(0, max);

  const people = [...selectTeam(s)].filter((u) => starts(u.name)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 6);
  const labels = customerLabels(s);
  const recent = selectConversations(s).filter((c) => c.status === "open" || wanted);
  const requests = recent.flatMap((c) => labels.filter((l) => l.ref.kind === "request" && l.ref.id === c.id));
  const customers = [...best(labels.filter((l) => l.ref.kind !== "request"), (l) => l.name, 4), ...best(requests, (l) => l.name, 2)];
  const newest = [...selectIssues(s)].sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || b.number - a.number);
  const keyOf = (i: Issue) => `${ISSUE_PREFIX}-${i.number}`;
  const numbered = wanted ? newest.filter((i) => starts(keyOf(i)) || String(i.number).startsWith(wanted)) : [];
  const issues = [...new Set([...numbered, ...best(newest, (i) => i.title, 4)])].slice(0, 4);
  return [
    ...people.map((u) => ({ key: u.id, name: u.name, detail: u.agentOf ? "Agent" : "", insert: `@${u.name}` })),
    ...customers.map((l) => ({ key: refTo(l.ref), name: l.name, detail: l.detail, insert: `@${l.name}` })),
    ...issues.map((i) => ({ key: i.id, name: i.title, detail: keyOf(i), insert: keyOf(i) })),
  ];
}
