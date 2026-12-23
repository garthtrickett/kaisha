import type { KaishaClient } from "@kaisha/client";
import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { completeMention, mentionBeingTyped, suggestionsFor, type Suggestion } from "./mentions";

/**
 * A text field that suggests people, issues and customers after an @. What's typed names
 * customers, so pass it through `toStored` before sending it, and `toTyped` to change it.
 */
export function MentionArea({
  client,
  value,
  onText,
  suggest = true,
  list,
  grow = false,
  onKeyDown,
  ...rest
}: Omit<ComponentProps<"textarea">, "value" | "onChange" | "onSelect"> & {
  client: KaishaClient;
  value: string;
  onText: (text: string) => void;
  /** Off where a customer will read it. */
  suggest?: boolean;
  /** Where the suggestions go: over what's above, or making room below. */
  list: "above" | "below";
  /** Grows with what's in it. */
  grow?: boolean;
}) {
  const [cursor, setCursor] = useState(0);
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState(true);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const cursorAfterRender = useRef<number | null>(null);
  const typed = dismissed || !suggest ? null : mentionBeingTyped(value, cursor);
  const matches = typed === null ? [] : suggestionsFor(client.getState(), typed);

  useLayoutEffect(() => {
    if (cursorAfterRender.current === null) return;
    input.current?.setSelectionRange(cursorAfterRender.current, cursorAfterRender.current);
    cursorAfterRender.current = null;
  }, [value]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el || !grow) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 240)}px`;
  }, [value, grow]);

  const pick = ({ insert }: Suggestion) => {
    const done = completeMention(value, cursor, insert);
    cursorAfterRender.current = done.cursor;
    onText(done.text);
    setCursor(done.cursor);
    setPicked(0);
    input.current?.focus();
  };

  return (
    <div className="mention-area">
      <textarea
        {...rest}
        ref={input}
        value={value}
        onChange={(e) => {
          onText(e.target.value);
          setCursor(e.target.selectionStart);
          setPicked(0);
          setDismissed(false);
        }}
        onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
        onKeyDown={(e) => {
          if (matches.length && !e.nativeEvent.isComposing) {
            const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            if (step) {
              e.preventDefault();
              return setPicked((picked + step + matches.length) % matches.length);
            }
            if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
              e.preventDefault();
              return pick(matches[picked] ?? matches[0]!);
            }
            if (e.key === "Escape") {
              e.preventDefault(); // or it closes the dialog this is in
              e.stopPropagation();
              return setDismissed(true);
            }
          }
          onKeyDown?.(e);
        }}
      />
      {matches.length > 0 && (
        <ul className={`suggestions ${list}`} role="listbox">
          {matches.map((s, i) => (
            <li
              key={s.key}
              role="option"
              aria-selected={i === picked}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
            >
              <span className="suggestion-name">{s.name}</span> <span className="muted small">{s.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
