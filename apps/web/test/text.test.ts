import type { MailMessage, User } from "@kaisha/protocol";
import { describe, expect, it } from "vitest";
import { completeMention, emailPage, issueFromMessage, matchUsers, mentionBeingTyped, replyRecipients, tokenize } from "../src/format";
import { channelUrl, issueUrl, parseRoute } from "../src/route";

const kinds = (body: string) => tokenize(body).map((t) => `${t.kind}:${t.text}`);
const user = (name: string): User => ({ id: name, name, createdAt: 0 });

describe("tokenize", () => {
  it("finds links, code, mentions and issues", () => {
    expect(kinds("hi @bob. see KAI-12 at https://x.test/a?b=1).")).toEqual([
      "text:hi ",
      "mention:@bob",
      "text:. see ",
      "issue:KAI-12",
      "text: at ",
      "link:https://x.test/a?b=1",
      "text:).",
    ]);
  });

  it("leaves code and email addresses alone", () => {
    expect(kinds("`@bob KAI-1`")).toEqual(["code:@bob KAI-1"]);
    expect(kinds("```\n@bob\n```")).toEqual(["block:@bob"]);
    expect(kinds("jo@team.test")).toEqual(["text:jo@team.test"]);
  });

  it("only links to web addresses", () => {
    expect(kinds("javascript:alert(1)")).toEqual(["text:javascript:alert(1)"]);
  });

  it("loses no text", () => {
    const body = "a `b` c\n```x```  @d KAI-1 https://e.test!";
    const lengths = tokenize(body).reduce((n, t) => n + t.text.length, 0);
    expect(lengths).toBe(body.length - "``".length - "``````".length);
  });
});

describe("mention completion", () => {
  it("knows when a name is being typed", () => {
    expect(mentionBeingTyped("hey @bo", 7)).toBe("bo");
    expect(mentionBeingTyped("@", 1)).toBe("");
    expect(mentionBeingTyped("jo@bo", 5)).toBeNull();
    expect(mentionBeingTyped("@bob hi", 7)).toBeNull();
  });

  it("completes in the middle of a message", () => {
    expect(completeMention("hey @bo there", 7, "bob")).toEqual({ text: "hey @bob  there", cursor: 9 });
    expect(matchUsers([user("Bob"), user("alice"), user("bo")], "b").map((u) => u.name)).toEqual(["bo", "Bob"]);
  });
});

describe("issueFromMessage", () => {
  const message = { id: "m1", channelId: "c1", body: "Login is broken\nSteps: …" } as Parameters<typeof issueFromMessage>[0];
  it("uses the first line as the title and links back", () => {
    expect(issueFromMessage(message)).toEqual({
      title: "Login is broken",
      description: "Login is broken\nSteps: …",
      source: { channelId: "c1", messageId: "m1" },
    });
    expect(issueFromMessage({ ...message, body: "short" }).description).toBe("");
  });
});

describe("routes", () => {
  it("round-trips links", () => {
    expect(parseRoute(channelUrl("c1", "m1"))).toEqual({ page: "channel", channelId: "c1", messageId: "m1" });
    expect(parseRoute(issueUrl(12))).toEqual({ page: "issue", number: 12, messageId: null });
    expect(parseRoute("#/i/x")).toEqual({ page: "home" });
    expect(parseRoute("")).toEqual({ page: "home" });
  });
});

describe("email", () => {
  const person = (address: string) => ({ name: "", address });
  const mail = (over: Partial<MailMessage>) =>
    ({ from: person("jo@x"), to: [person("Me@x"), person("al@x")], cc: [person("cy@x")], replyTo: [], outgoing: false, ...over }) as MailMessage;

  it("answers the sender, or everyone but yourself", () => {
    expect(replyRecipients(mail({}), "me@x", false)).toEqual({ to: ["jo@x"], cc: [] });
    expect(replyRecipients(mail({}), "me@x", true)).toEqual({ to: ["jo@x"], cc: ["al@x", "cy@x"] });
    expect(replyRecipients(mail({ replyTo: [person("list@x")] }), "me@x", false).to).toEqual(["list@x"]);
  });

  it("continues with the same people after your own message", () => {
    expect(replyRecipients(mail({ from: person("me@x"), outgoing: true }), "me@x", false)).toEqual({ to: ["al@x"], cc: [] });
  });

  it("puts the content policy before anything the sender wrote", () => {
    const page = emailPage("<p>hi</p>", false);
    expect(page.indexOf("Content-Security-Policy")).toBeLessThan(page.indexOf("<p>hi"));
    expect(page).not.toContain("https:");
    expect(emailPage("", true)).toContain("img-src data: https:");
  });
});
