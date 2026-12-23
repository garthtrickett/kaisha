/** Pure: reading Markdown. It's drawn from these tokens, never as HTML, so nothing written in it can run. */
import { Marked, type Token } from "marked";

/** A line break counts, since not everyone who writes here thinks in Markdown. */
const parser = new Marked({ gfm: true, breaks: true });

export const parseMarkdown = (text: string): readonly Token[] => parser.lexer(text);

const childrenOf = (t: Token): readonly Token[] => {
  if (t.type === "table") return [];
  return ("items" in t ? (t.items as Token[]) : "tokens" in t ? t.tokens : null) ?? [];
};

/** Where the space or x of each checkbox is, in the order they're drawn. Items lose their indent when parsed, so lines are found again in turn. */
export function checkboxesIn(text: string): readonly number[] {
  const found: number[] = [];
  let at = 0;
  const pass = (line: string): number => {
    const start = text.indexOf(line.trim(), at);
    if (start >= 0) at = start + line.trim().length;
    return start;
  };
  const visit = (t: Token): void => {
    if (t.type === "code") return t.raw.split("\n").forEach(pass); // may hold what only looks like a checkbox
    if (t.type === "list_item" && "task" in t && t.task) {
      const line = t.raw.trimStart().split("\n")[0]!;
      const start = pass(line);
      if (start >= 0) found.push(start + line.indexOf("[") + 1);
    }
    childrenOf(t).forEach(visit);
  };
  parseMarkdown(text).forEach(visit);
  return found;
}

export function toggleCheckbox(text: string, index: number): string {
  const at = checkboxesIn(text)[index];
  if (at === undefined || !/^[ xX]\]/.test(text.slice(at))) return text;
  return `${text.slice(0, at)}${text[at] === " " ? "x" : " "}${text.slice(at + 1)}`;
}
