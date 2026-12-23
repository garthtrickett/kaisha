/** Files being added to something that's still being written. Shared by every place you can write. */
import { MAX_FILE_BYTES, MAX_FILE_LABEL, type Attachment } from "@kaisha/protocol";
import { useEffect, useRef, useState } from "react";

type Upload = Readonly<{ key: number; name: string; type: string; preview: string }> &
  (Readonly<{ state: "uploading" | "failed" }> | Readonly<{ state: "done"; attachment: Attachment }>);

let nextKey = 0;

export function useUploads(upload: (file: File) => Promise<Attachment>, onProblem: (message: string) => void) {
  const [uploads, setUploads] = useState<readonly Upload[]>([]);
  const previews = useRef<readonly string[]>([]);
  useEffect(() => () => previews.current.forEach((p) => URL.revokeObjectURL(p)), []);

  const add = (files: Iterable<File>) => {
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) {
        onProblem(`${file.name} is too big. Files can be up to ${MAX_FILE_LABEL}.`);
        continue;
      }
      const preview = URL.createObjectURL(file);
      previews.current = [...previews.current, preview];
      const shared = { key: nextKey++, name: file.name, type: file.type, preview };
      const settle = (to: Upload) => setUploads((all) => all.map((u) => (u.key === shared.key ? to : u)));
      setUploads((all) => [...all, { ...shared, state: "uploading" }]);
      upload(file).then(
        (attachment) => settle({ ...shared, state: "done", attachment }),
        (err: Error) => {
          settle({ ...shared, state: "failed" });
          onProblem(`${file.name} wasn't added: ${err.message}`);
        },
      );
    }
  };

  return {
    uploads,
    add,
    attachments: uploads.flatMap((u) => (u.state === "done" ? [u.attachment] : [])),
    isUploading: uploads.some((u) => u.state === "uploading"),
    remove: (key: number) => setUploads((all) => all.filter((u) => u.key !== key)),
    clear: () => setUploads([]),
  };
}

/** A recording has no length yet, which players show as 0:00. Looking for its end makes them work it out. */
function findLength(audio: HTMLAudioElement): void {
  if (audio.duration !== Infinity) return;
  audio.addEventListener("durationchange", () => (audio.currentTime = 0), { once: true });
  audio.currentTime = Number.MAX_SAFE_INTEGER;
}

export function UploadList({ uploads, onRemove }: { uploads: readonly Upload[]; onRemove: (key: number) => void }) {
  if (!uploads.length) return null;
  return (
    <div className="uploads">
      {uploads.map((u) => (
        <span key={u.key} className={`chip ${u.state}`}>
          {u.type.startsWith("audio/") && (
            <audio src={u.preview} controls preload="metadata" aria-label={u.name} onLoadedMetadata={(e) => findLength(e.currentTarget)} />
          )}
          {/^image\/(png|jpeg|gif|webp|avif)$/.test(u.type) && <img src={u.preview} alt="" />}
          {!u.type.startsWith("audio/") && u.name}
          {u.state === "uploading" && " …"}
          {u.state === "failed" && " failed"}
          <button type="button" className="icon" aria-label={`Remove ${u.name}`} onClick={() => onRemove(u.key)}>
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

/** The + button. */
export function AttachButton({ onFiles }: { onFiles: (files: Iterable<File>) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="icon" aria-label="Attach files" title="Attach files" onClick={() => picker.current?.click()}>
        +
      </button>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
    </>
  );
}
