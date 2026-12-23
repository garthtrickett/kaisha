import { acceptCompletion, autocompletion, closeCompletion, completionKeymap, completionStatus, type CompletionContext } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import { Annotation, Prec, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, placeholder as placeholderText, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { KaishaClient } from "@kaisha/client";
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { marksFor, smallestChange } from "./marks";
import { mentionBeingTyped, namesPattern, suggestionsFor } from "./mentions";

export type EditorProps = Readonly<{
  client: KaishaClient;
  /** With names for what it mentions, as `toTyped` gives it. */
  value: string;
  onText: (text: string) => void;
  label: string;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  /** Ctrl or ⌘ with Enter. */
  onDone?: () => void;
  onCancel?: () => void;
  onLeave?: () => void;
}>;

/** Escape closes the suggestions if they're shown. If they're only being looked up, it's meant for the editor. */
const suggestionKeys = [
  ...completionKeymap.filter((k) => k.key !== "Escape"),
  { key: "Escape", run: (v: EditorView) => completionStatus(v.state) === "active" && closeCompletion(v) },
  { key: "Tab", run: acceptCompletion },
];

/** A change that came from outside, so it isn't reported back as something typed. */
const fromOutside = Annotation.define<boolean>();

class Checkbox extends WidgetType {
  constructor(readonly isDone: boolean) {
    super();
  }
  override eq(other: Checkbox): boolean {
    return other.isDone === this.isDone;
  }
  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.isDone;
    box.setAttribute("aria-label", "Done");
    box.addEventListener("mousedown", (e) => e.preventDefault()); // or the text loses focus, and is done being edited
    box.addEventListener("click", (e) => {
      e.preventDefault(); // it's drawn again from the text
      const at = view.posAtDOM(box) + 1;
      view.dispatch({ changes: { from: at, to: at + 1, insert: this.isDone ? " " : "x" }, userEvent: "input" });
    });
    return box;
  }
}

const ruler = document.createElement("canvas").getContext("2d");
const widthOf = (text: string, font: string): number => {
  if (!ruler) return 0;
  ruler.font = font;
  return ruler.measureText(text).width;
};

const styling = (names: RegExp) => {
  const draw = (view: EditorView): DecorationSet => {
    const { from, to } = view.viewport;
    const { font } = getComputedStyle(view.contentDOM);
    const ranges = marksFor(view.state.doc.toString(), syntaxTree(view.state), from, to, names).map((m): Range<Decoration> => {
      switch (m.kind) {
        case "line":
          return Decoration.line({ class: m.class }).range(m.from);
        case "item":
          return Decoration.line({ class: "md-item", attributes: { style: `--hang: ${widthOf(m.lead, font)}px` } }).range(m.from);
        case "text":
          return Decoration.mark({ class: m.class }).range(m.from, m.to);
        case "checkbox":
          return Decoration.replace({ widget: new Checkbox(m.isDone) }).range(m.from, m.to);
      }
    });
    return Decoration.set(ranges, true);
  };
  return ViewPlugin.fromClass(
    class {
      drawn: DecorationSet;
      constructor(view: EditorView) {
        this.drawn = draw(view);
      }
      update(u: ViewUpdate): void {
        // Long texts are parsed bit by bit, so the tree can change by itself.
        if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.drawn = draw(u.view);
      }
    },
    { decorations: (p) => p.drawn },
  );
};

const mentions = (client: KaishaClient) => (context: CompletionContext) => {
  const line = context.state.doc.lineAt(context.pos);
  const typed = mentionBeingTyped(line.text, context.pos - line.from);
  if (typed === null) return null;
  const options = suggestionsFor(client.getState(), typed).map((s) => ({ label: s.name, detail: s.detail, apply: `${s.insert} ` }));
  return { from: context.pos - typed.length - 1, options, filter: false };
};

/** Where Markdown is written. Loaded only once it's needed: see LazyEditor. */
export default function MarkdownEditor(props: EditorProps) {
  const { client, value, label, placeholder, className } = props;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef(props);
  latest.current = props;

  useLayoutEffect(() => {
    /** Leaves the key alone if there's nothing for it to do. */
    const act = (name: "onDone" | "onCancel") => () => {
      latest.current[name]?.();
      return latest.current[name] !== undefined;
    };
    const editor = new EditorView({
      parent: host.current!,
      doc: latest.current.value,
      extensions: [
        Prec.highest(keymap.of(suggestionKeys)),
        Prec.high(keymap.of([{ key: "Mod-Enter", run: act("onDone") }])),
        autocompletion({ override: [mentions(client)], icons: false, defaultKeymap: false, activateOnTypingDelay: 0, interactionDelay: 0 }),
        history(),
        search({ top: true }),
        markdown({ base: markdownLanguage }),
        keymap.of([...searchKeymap, { key: "Escape", run: act("onCancel") }, ...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        styling(namesPattern(client.getState())),
        placeholderText(placeholder ?? ""),
        EditorView.contentAttributes.of({ "aria-label": label, spellcheck: "true", autocapitalize: "sentences", autocorrect: "on" }),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged || u.transactions.some((t) => t.annotation(fromOutside))) return;
          // At once, so what comes back as `value` is never behind what's typed.
          flushSync(() => latest.current.onText(u.state.doc.toString()));
        }),
        EditorView.domEventHandlers({
          blur: (e, v) => {
            if (view.current !== v) return; // removed, perhaps because it was cancelled
            if (!(e.relatedTarget instanceof Node && v.dom.contains(e.relatedTarget))) latest.current.onLeave?.();
          },
        }),
      ],
    });
    view.current = editor;
    if (latest.current.autoFocus) {
      editor.dispatch({ selection: { anchor: editor.state.doc.length } });
      editor.focus();
    }
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, [client, label, placeholder]);

  useLayoutEffect(() => {
    const editor = view.current;
    const [before, after] = [editor?.state.doc.toString(), value.replace(/\r\n?/g, "\n")];
    if (!editor || before === undefined || before === after) return;
    editor.dispatch({ changes: smallestChange(before, after), annotations: fromOutside.of(true) });
  }, [value]);

  return <div ref={host} className={`markdown-editor ${className ?? ""}`} />;
}
