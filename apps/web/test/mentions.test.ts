import { initialState, type State } from "@kaisha/client";
import type { Company, Contact, Conversation, Issue, User } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { completeMention, mentionBeingTyped, namesPattern, readable, suggestionsFor, toStored, toTyped } from "../src/mentions";

const user = (name: string): User => ({ id: `u-${name}`, name, createdAt: 0, agentOf: null, removed: false });
const company = (id: string, name: string): Company => ({ id, version: 1, name });
const contact = (id: string, name: string, companyId: string): Contact => ({ id, version: 1, companyId, name, email: `${id}@x.test`, canSignIn: true });
const request = (id: string, subject: string, contactId: string): Conversation => ({ id, version: 1, contactId, subject, status: "open", preview: "", at: 1, waiting: true, createdAt: 1, draft: null });
const issue = (number: number, title: string, status: Issue["status"] = "todo") => ({ id: `i${number}`, number, title, status, version: 1 }) as Issue;
const keyed = <T extends { id: string }>(...items: T[]) => Object.fromEntries(items.map((i) => [i.id, i]));

const s: State = {
  ...initialState,
  users: keyed(user("bob"), user("alice"), user("acme")),
  companies: keyed(company("c1", "Acme"), company("c2", "Acme North"), company("c3", "Big (Co.)?")),
  contacts: keyed(contact("p1", "Jo", "c2"), contact("p2", "Jo", "c2")),
  conversations: keyed(request("r1", "Phone won't ring", "p1")),
  issues: keyed(issue(1, "Phone rings twice"), issue(12, "Bold buttons"), issue(2, "Boring", "done")),
};

describe("typing a mention", () => {
  it("knows when something is being named", () => {
    expect(mentionBeingTyped("hey @bo", 7)).toBe("bo");
    expect(mentionBeingTyped("@", 1)).toBe("");
    expect(mentionBeingTyped("@Acme No", 8)).toBe("Acme No");
    expect(mentionBeingTyped("jo@bo", 5)).toBeNull();
    expect(mentionBeingTyped("@bob ", 5)).toBeNull(); // done with that one
    expect(mentionBeingTyped("@bob\nhi", 7)).toBeNull();
  });

  it("completes in the middle of a message", () => {
    expect(completeMention("hey @bo there", 7, "@bob")).toEqual({ text: "hey @bob  there", cursor: 9 });
    expect(completeMention("see @Phone ri", 13, "KAI-1")).toEqual({ text: "see KAI-1 ", cursor: 10 });
  });

  const names = (typed: string) => suggestionsFor(s, typed).map((x) => x.insert);
  it("suggests people first, then customers and issues", () => {
    expect(names("bo")).toEqual(["@bob", "KAI-12", "KAI-2"]); // finished issues last
    expect(names("phone")).toEqual(["@Phone won't ring", "KAI-1"]);
    expect(names("Jo")).toEqual(["@Jo (Acme North)", "@Jo (Acme North) (2)"]);
    expect(names("kai-1")).toEqual(["KAI-12", "KAI-1"]);
    expect(names("12")).toEqual(["KAI-12"]);
  });

  it("stays out of the way of a sentence", () => {
    expect(names("bob can you")).toEqual([]);
    expect(names("rings twice")).toEqual([]);
    expect(names("Acme n")).toEqual(["@Acme North"]);
  });
});

describe("text with customers in it", () => {
  it("is typed by name and kept by id", () => {
    const typed = "@Acme North and @Acme (2)? Not @acme. Ask @Jo (Acme North) (2), re @Big (Co.)? and @Phone won't ring.";
    const stored = "<company:c2> and <company:c1>? Not @acme. Ask <person:p2>, re <company:c3> and <request:r1>.";
    expect(toStored(s, typed)).toBe(stored);
    expect(toTyped(s, stored)).toBe(typed);
    expect(readable(s, stored)).toBe("Acme North and Acme? Not @acme. Ask Jo (Acme North), re Big (Co.)? and Phone won't ring.");
  });

  it("leaves everything else alone", () => {
    for (const text of ["`@Acme North`", "```\n@Acme North\n```", "me@Acme North", "@Acme Northern", "Acme North"]) expect(toStored(s, text)).toBe(text);
    expect(toTyped(s, "<company:gone>")).toBe("<company:gone>");
    expect(readable(s, "<company:gone> called")).toBe("a customer called");
  });
});

describe("resources", () => {
  const plan = { id: "d1", version: 1, title: "Boat plan", body: "", creatorId: "u", editorId: "u", createdAt: 0, updatedAt: 0 };
  const withPlan: State = { ...s, resources: keyed(plan) };
  it("are suggested and kept by id like customers are", () => {
    expect(suggestionsFor(withPlan, "boat")).toMatchObject([{ insert: "@Boat plan", detail: "Resource" }]);
    expect(toStored(withPlan, "see @Boat plan.")).toBe("see <resource:d1>.");
    expect(toTyped(withPlan, "see <resource:d1>.")).toBe("see @Boat plan.");
    expect(readable(s, "see <resource:d1>")).toBe("see a deleted resource");
  });

  it("are found while writing, along with everyone and everything else", () => {
    const found = "hi @bob, @Acme North has KAI-1, @Boat plan, not @ACME and me@bob.test".match(namesPattern(withPlan));
    expect(found).toEqual(["@bob", "@Acme North", "KAI-1", "@Boat plan"]);
  });
});
