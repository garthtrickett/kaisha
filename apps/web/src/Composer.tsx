import { selectTeam, type KaishaClient } from "@kaisha/client";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { completeMention, matchUsers, mentionBeingTyped } from "./format";
import { RecordButton } from "./RecordButton";
import { AttachButton, UploadList, useUploads } from "./Uploads";
import { useSelector } from "./useSelector";

/** Unsent text per conversation, so switching channels doesn't lose it. */
const drafts = new Map<string, string>();

export function Composer({
  client,
  channelId,
  parentId = null,
  placeholder,
}: {
  client: KaishaClient;
  channelId: string;
  parentId?: string | null;
  placeholder: string;
}) {
  const draftKey = parentId ?? channelId;
  const [text, setTextState] = useState(() => drafts.get(draftKey) ?? "");
  const [cursor, setCursor] = useState(0);
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const team = useSelector(client, selectTeam);
  const input = useRef<HTMLTextAreaElement>(null);
  const cursorAfterRender = useRef<number | null>(null);

  const typed = dismissed ? null : mentionBeingTyped(text, cursor);
  const matches = typed === null ? [] : matchUsers(team, typed);
  const problem = (message: string) => client.notify(message);
  const { uploads, add: addFiles, attachments, isUploading, remove, clear } = useUploads((file) => client.upload(file), problem);
  const canSend = !isUploading && (text.trim() !== "" || attachments.length > 0);

  const setText = (value: string) => {
    drafts.set(draftKey, value);
    setTextState(value);
  };

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 240)}px`;
    if (cursorAfterRender.current !== null) {
      el.setSelectionRange(cursorAfterRender.current, cursorAfterRender.current);
      cursorAfterRender.current = null;
    }
  }, [text]);

  const send = () => {
    if (!canSend) return;
    client.sendMessage(channelId, text, parentId, attachments);
    setText("");
    clear();
  };

  const pick = (name: string) => {
    const done = completeMention(text, cursor, name);
    cursorAfterRender.current = done.cursor;
    setText(done.text);
    setCursor(done.cursor);
    setPicked(0);
    input.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (matches.length) {
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (step) {
        e.preventDefault();
        return setPicked((picked + step + matches.length) % matches.length);
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        return pick(matches[picked]?.name ?? matches[0]!.name);
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        return setDismissed(true);
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div
      className="composer"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        addFiles(e.dataTransfer.files);
      }}
    >
      {matches.length > 0 && (
        <ul className="suggestions" role="listbox">
          {matches.map((u, i) => (
            <li
              key={u.id}
              role="option"
              aria-selected={i === picked}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(u.name);
              }}
            >
              {u.name}
            </li>
          ))}
        </ul>
      )}
      <div className="composer-box">
        <UploadList uploads={uploads} onRemove={remove} />
        <div className="composer-row">
          <AttachButton onFiles={addFiles} />
          <textarea
            ref={input}
            autoFocus={matchMedia("(hover: hover)").matches}
            rows={1}
            value={text}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={(e) => {
              setText(e.target.value);
              setCursor(e.target.selectionStart);
              setPicked(0);
              setDismissed(false);
            }}
            onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              if (!e.clipboardData.files.length) return;
              e.preventDefault();
              addFiles(e.clipboardData.files);
            }}
          />
          <RecordButton onDone={(note) => addFiles([note])} onProblem={problem} />
          <button className="icon send" aria-label="Send" title="Send" disabled={!canSend} onClick={send}>
            ↑
          </button>
        </div>
      </div>
    </div>
  );
}
