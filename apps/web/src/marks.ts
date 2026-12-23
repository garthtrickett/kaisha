/**
 * Pure: how Markdown looks while it's being written. Everything stays visible and nothing
 * moves as the cursor passes: headings are large and bold is bold, with the # and ** dimmed.
 */
import type { SyntaxNode, Tree } from "@lezer/common";

export type Mark =
  /** A whole line, for what changes its size or edge. */
  | Readonly<{ kind: "line"; from: number; class: string }>
  | Readonly<{ kind: "text"; from: number; to: number; class: string }>
  /** The [ ] of a checkbox. */
  | Readonly<{ kind: "checkbox"; from: number; to: number; isDone: boolean }>
  /** A line of a list item. When it wraps, the rest hangs from where the text after `lead` starts. */
  | Readonly<{ kind: "item"; from: number; lead: string }>;

const DIM = "md-dim";
const TEXT_CLASS: Readonly<Record<string, string>> = {
  HeaderMark: DIM,
  EmphasisMark: DIM,
  CodeMark: DIM,
  CodeInfo: DIM,
  LinkMark: DIM,
  LinkTitle: DIM,
  LinkLabel: DIM,
  LinkReference: DIM,
  QuoteMark: DIM,
  ListMark: DIM,
  StrikethroughMark: DIM,
  TableDelimiter: DIM,
  URL: "md-url",
  StrongEmphasis: "md-strong",
  Emphasis: "md-em",
  Strikethrough: "md-strike",
  InlineCode: "md-code",
  FencedCode: "md-code",
  CodeBlock: "md-code",
  Link: "md-link",
  Autolink: "md-link",
};
const CODE = new Set(["InlineCode", "FencedCode", "CodeBlock", "CodeText"]);

const lineStart = (doc: string, at: number): number => doc.lastIndexOf("\n", at - 1) + 1;

function linesIn(doc: string, from: number, to: number): readonly number[] {
  const starts: number[] = [];
  for (let at = lineStart(doc, from); at <= to; ) {
    starts.push(at);
    const next = doc.indexOf("\n", at);
    if (next < 0 || next >= to) break;
    at = next + 1;
  }
  return starts;
}

const isIn = (node: SyntaxNode | null, name: string): boolean => node !== null && (node.name === name || isIn(node.parent, name));

/** What to draw between `from` and `to`. `names` finds the people, issues and others that are named. */
export function marksFor(doc: string, tree: Tree, from: number, to: number, names: RegExp): readonly Mark[] {
  const marks: Mark[] = [];
  /** By line. An item inside another comes later, and its lines hang from where it starts itself. */
  const leads = new Map<number, string>();
  const lines = (node: { from: number; to: number }) => linesIn(doc, Math.max(node.from, from), Math.min(node.to, to));

  tree.iterate({
    from,
    to,
    enter: (ref) => {
      const { name } = ref;
      const level = /^(?:ATXHeading|SetextHeading)(\d)$/.exec(name)?.[1];
      if (level) return void marks.push({ kind: "line", from: lineStart(doc, ref.from), class: `md-h${level}` });
      if (name === "Table" || name === "HorizontalRule") {
        for (const at of lines(ref)) marks.push({ kind: "line", from: at, class: name === "Table" ? "md-table" : "md-rule" });
      }
      if (name === "Blockquote" && !isIn(ref.node.parent, "Blockquote")) for (const at of lines(ref)) marks.push({ kind: "line", from: at, class: "md-quote" });
      if (name === "ListItem") {
        const mark = ref.node.firstChild;
        if (mark?.name === "ListMark") {
          const space = /^ {1,4}/.exec(doc.slice(mark.to, mark.to + 4))?.[0].length ?? 1;
          for (const at of lines(ref)) leads.set(at, doc.slice(lineStart(doc, ref.from), mark.to + space));
        }
      }
      if (name === "TableHeader") marks.push({ kind: "text", from: ref.from, to: ref.to, class: "md-strong" });
      if (name === "TaskMarker") marks.push({ kind: "checkbox", from: ref.from, to: ref.to, isDone: doc[ref.from + 1] !== " " });
      if (name === "Task" && doc[ref.from + 1] !== " " && ref.to > ref.from + 4) marks.push({ kind: "text", from: ref.from + 4, to: ref.to, class: "md-done" });
      // The backslash is what's extra. What it protects is text.
      if (name === "Escape") marks.push({ kind: "text", from: ref.from, to: ref.from + 1, class: DIM });
      const style = TEXT_CLASS[name];
      if (style && ref.to > ref.from) marks.push({ kind: "text", from: ref.from, to: ref.to, class: style });
    },
  });
  for (const [at, lead] of leads) marks.push({ kind: "item", from: at, lead });
  const start = lineStart(doc, from);
  for (const m of doc.slice(start, to).matchAll(names)) {
    const at = start + m.index;
    if (!CODE.has(tree.resolveInner(at, 1).name)) marks.push({ kind: "text", from: at, to: at + m[0].length, class: "mention" });
  }
  return marks;
}

/** The smallest change from one text to the other, so a cursor elsewhere stays where it is. */
export function smallestChange(before: string, after: string): Readonly<{ from: number; to: number; insert: string }> {
  const most = Math.min(before.length, after.length);
  let head = 0;
  while (head < most && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { from: head, to: before.length - tail, insert: after.slice(head, after.length - tail) };
}
