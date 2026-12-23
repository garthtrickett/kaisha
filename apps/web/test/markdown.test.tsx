import { KaishaClient } from "@kaisha/client";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/Markdown";
import { checkboxesIn, toggleCheckbox } from "../src/markdown";
import { marksFor, smallestChange, type Mark } from "../src/marks";

const client = new KaishaClient({ wsUrl: "ws://test", newClientId: () => "", now: () => 0 } as never);
const html = (text: string) => renderToStaticMarkup(<Markdown client={client} text={text} />).replace(/^<div class="markdown">|<\/div>$/g, "");

describe("reading Markdown", () => {
  it("draws what's written", () => {
    expect(html("# Hi *you*\n\none\ntwo **bold** `a<b`")).toBe("<h1>Hi <em>you</em></h1><p>one<br/>two <strong>bold</strong> <code>a&lt;b</code></p>");
    expect(html("3. a\n4. b")).toBe('<ol start="3"><li>a</li><li>b</li></ol>');
    expect(html("|a|b|\n|-|-:|\n|1|2|")).toContain('<td style="text-align:right">2</td>');
    expect(html("a & b \\* c &amp; d")).toContain("a &amp; b * c");
  });

  it("never lets through HTML, scripts or pictures", () => {
    expect(html("<img src=x onerror=alert(1)>\n\nhi <b>x</b>")).toBe("&lt;img src=x onerror=alert(1)&gt;<p>hi &lt;b&gt;x&lt;/b&gt;</p>");
    expect(html("[x](javascript:alert(1)) [y](data:text/html,1)")).not.toContain("<a");
    expect(html("![pic](https://x.test/p.png)")).toBe('<p><a href="https://x.test/p.png" target="_blank" rel="noreferrer">pic</a></p>');
  });

  it("makes one link of a web address, whatever is in it", () => {
    expect(html("https://x.test/KAI-1")).toBe('<p><a href="https://x.test/KAI-1" target="_blank" rel="noreferrer">https://x.test/KAI-1</a></p>');
    expect(html("[see **KAI-1**](https://x.test)").match(/<a/g)!.length).toBe(1);
    expect(html("KAI-1")).toContain('href="#/i/1"');
  });

  it("names what's referred to, also where Markdown sees a web address", () => {
    expect(html("For <resource:abc123>")).toBe("<p>For a deleted resource</p>");
    expect(html("**<company:abc123>**")).toContain("a customer");
  });
});

describe("checkboxes", () => {
  const list = "- [ ] one\n  - [x] two\n\n```\n- [ ] one\n```\n\n1. [ ] three\n   more\n- not one [ ]\n> - [ ] four";
  it("finds each, also when nested or quoted, but not in code", () => {
    expect(checkboxesIn(list).map((at) => list.slice(at - 1, at + 7))).toEqual(["[ ] one\n", "[x] two\n", "[ ] three".slice(0, 8), "[ ] four"]);
    expect(html(list).match(/type="checkbox"/g)!.length).toBe(4);
  });

  it("ticks and unticks one", () => {
    expect(toggleCheckbox(list, 0)).toBe(list.replace("[ ] one", "[x] one"));
    expect(toggleCheckbox(list, 1)).toBe(list.replace("[x] two", "[ ] two"));
    expect(toggleCheckbox(list, 2)).toBe(list.replace("[ ] three", "[x] three"));
    expect(toggleCheckbox(list, 9)).toBe(list);
    expect(toggleCheckbox("- [ ] a\n- [ ] a", 1)).toBe("- [ ] a\n- [x] a");
  });
});

describe("writing Markdown", () => {
  const { parser } = markdown({ base: markdownLanguage }).language;
  const marks = (doc: string, from = 0, to = doc.length) => marksFor(doc, parser.parse(doc), from, to, /@bob\b|\bKAI-\d+\b/g);
  const texts = (doc: string) => marks(doc).flatMap((m) => (m.kind === "text" ? [`${m.class.replace("md-", "")}:${doc.slice(m.from, m.to)}`] : []));
  const of = (kind: Mark["kind"], doc: string) => marks(doc).filter((m) => m.kind === kind);

  it("dims the marks and styles what they apply to", () => {
    expect(of("line", "a\n## Title")).toEqual([{ kind: "line", from: 2, class: "md-h2" }]);
    expect(texts("## Title")).toEqual(["dim:##"]);
    expect(texts("**b**")).toEqual(["strong:**b**", "dim:**", "dim:**"]);
    expect(texts("~~b~~ `c`")).toEqual(expect.arrayContaining(["strike:~~b~~", "code:`c`"]));
    expect(texts("\\* x")).toEqual(["dim:\\"]);
  });

  it("marks names, except in code", () => {
    expect(texts("@bob see KAI-1 `KAI-2`")).toEqual(expect.arrayContaining(["mention:@bob", "mention:KAI-1"]));
    expect(texts("`KAI-2`\n\n```\n@bob\n```").filter((t) => t.startsWith("mention"))).toEqual([]);
  });

  it("hangs list items from their text, and finds their checkboxes", () => {
    const doc = "- a\n  - [x] b\n1. c";
    expect(of("item", doc)).toEqual([
      { kind: "item", from: 0, lead: "- " },
      { kind: "item", from: 4, lead: "  - " },
      { kind: "item", from: 14, lead: "1. " },
    ]);
    expect(of("checkbox", doc)).toEqual([{ kind: "checkbox", from: 8, to: 11, isDone: true }]);
  });

  it("copes with a part of the text", () => {
    const doc = "> a\n> b\n\n# c\n\nd";
    expect(marks(doc, 9, 12).filter((m) => m.kind === "line")).toEqual([{ kind: "line", from: 9, class: "md-h1" }]);
    expect(of("line", doc).map((m) => m.from)).toEqual([0, 4, 9]);
  });

  it("changes as little as possible", () => {
    expect(smallestChange("abc", "abXc")).toEqual({ from: 2, to: 2, insert: "X" });
    expect(smallestChange("aa", "aaa")).toEqual({ from: 2, to: 2, insert: "a" });
    expect(smallestChange("abc", "")).toEqual({ from: 0, to: 3, insert: "" });
  });
});
