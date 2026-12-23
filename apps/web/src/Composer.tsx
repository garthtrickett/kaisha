import type { KaishaClient } from "@kaisha/client";
import { useState } from "react";
import { MentionArea } from "./MentionArea";
import { toStored } from "./mentions";
import { RecordButton } from "./RecordButton";
import { AttachButton, UploadList, useUploads } from "./Uploads";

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
  const problem = (message: string) => client.notify(message);
  const { uploads, add: addFiles, attachments, isUploading, remove, clear } = useUploads((file) => client.upload(file), problem);
  const canSend = !isUploading && (text.trim() !== "" || attachments.length > 0);

  const setText = (value: string) => {
    drafts.set(draftKey, value);
    setTextState(value);
  };

  const send = () => {
    if (!canSend) return;
    client.sendMessage(channelId, toStored(client.getState(), text), parentId, attachments);
    setText("");
    clear();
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
      <div className="composer-box">
        <UploadList uploads={uploads} onRemove={remove} />
        <div className="composer-row">
          <AttachButton onFiles={addFiles} />
          <MentionArea
            client={client}
            list="above"
            grow
            autoFocus={matchMedia("(hover: hover)").matches}
            rows={1}
            value={text}
            placeholder={placeholder}
            aria-label={placeholder}
            onText={setText}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              send();
            }}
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
