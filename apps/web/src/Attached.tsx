import { showAs, type Attachment } from "@kaisha/protocol";
import { fileSize } from "./format";

type Shown = Omit<Attachment, "id">;

/** A file where it was posted: shown or played if the browser can, otherwise to download. */
export function Attached({ file, url }: { file: Shown; url: string }) {
  if (file.state === "processing") {
    return (
      <span className="chip">
        {file.name} <span className="muted">Getting it ready…</span>
      </span>
    );
  }
  switch (showAs(file)) {
    case "image":
      return (
        <a className="image" href={url} target="_blank" rel="noreferrer">
          <img src={url} alt={file.name} loading="lazy" />
        </a>
      );
    case "video":
      return (
        <>
          <video className="player" src={url} controls playsInline preload="metadata" aria-label={file.name} />
          <Transcript file={file} />
        </>
      );
    case "audio":
      return (
        <>
          <audio className="player" src={url} controls preload="metadata" aria-label={file.name} />
          <Transcript file={file} />
        </>
      );
    case "download":
      return (
        <a className="chip" href={url} download={file.name}>
          {file.name} <span className="muted">{fileSize(file.size)}</span>
        </a>
      );
  }
}

const LONG = 300;

function Transcript({ file }: { file: Shown }) {
  if (file.state === "transcribing") return <p className="transcript">Writing out what's said…</p>;
  if (!file.transcript) return null;
  if (file.transcript.length <= LONG) return <p className="transcript">{file.transcript}</p>;
  return (
    <details className="transcript">
      <summary>{file.transcript.slice(0, 120)}…</summary>
      {file.transcript}
    </details>
  );
}
