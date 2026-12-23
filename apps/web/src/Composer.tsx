import { selectTeam, type KaishaClient } from "@kaisha/client";
import { MAX_FILE_BYTES, MAX_FILE_LABEL, type Attachment } from "@kaisha/protocol";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { completeMention, matchUsers, mentionBeingTyped } from "./format";
import { useSelector } from "./useSelector";

type Upload = { key: number; name: string; state: "uploading" | "failed" } | { key: number; name: string; state: "done"; attachment: Attachment };

/** Unsent text per conversation, so switching channels doesn't lose it. */
const drafts = new Map<string, string>();
let nextKey = 0;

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
  const [uploads, setUploads] = useState<readonly Upload[]>([]);
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const team = useSelector(client, selectTeam);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const cursorAfterRender = useRef<number | null>(null);

  const typed = dismissed ? null : mentionBeingTyped(text, cursor);
  const matches = typed === null ? [] : matchUsers(team, typed);
  const uploading = uploads.some((u) => u.state === "uploading");
  const attachments = uploads.flatMap((u) => (u.state === "done" ? [u.attachment] : []));
  const canSend = !uploading && (text.trim() !== "" || attachments.length > 0);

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
    setUploads([]);
  };

  const pick = (name: string) => {
    const done = completeMention(text, cursor, name);
    cursorAfterRender.current = done.cursor;
    setText(done.text);
    setCursor(done.cursor);
    setPicked(0);
    input.current?.focus();
  };

  const addFiles = (files: Iterable<File>) => {
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) {
        client.notify(`${file.name} is too big. Files can be up to ${MAX_FILE_LABEL}.`);
        continue;
      }
      const key = nextKey++;
      const settle = (to: Upload) => setUploads((all) => all.map((u) => (u.key === key ? to : u)));
      setUploads((all) => [...all, { key, name: file.name, state: "uploading" }]);
      client.upload(file).then(
        (attachment) => settle({ key, name: file.name, state: "done", attachment }),
        () => settle({ key, name: file.name, state: "failed" }),
      );
    }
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
        {uploads.length > 0 && (
          <div className="uploads">
            {uploads.map((u) => (
              <span key={u.key} className={`chip ${u.state}`}>
                {u.name}
                {u.state === "uploading" && " …"}
                {u.state === "failed" && " failed"}
                <button
                  className="icon"
                  aria-label={`Remove ${u.name}`}
                  onClick={() => setUploads(uploads.filter((x) => x.key !== u.key))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="composer-row">
          <button className="icon" aria-label="Attach files" title="Attach files" onClick={() => picker.current?.click()}>
            +
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              addFiles(e.target.files ?? []);
              e.target.value = "";
            }}
          />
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
          <button className="icon send" aria-label="Send" title="Send" disabled={!canSend} onClick={send}>
            ↑
          </button>
        </div>
      </div>
    </div>
  );
}
