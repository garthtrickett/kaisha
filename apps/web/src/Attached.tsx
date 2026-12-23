import { showAs, type Attachment } from "@kaisha/protocol";
import { fileSize } from "./format";

/** A file where it was posted: shown or played if the browser can, otherwise to download. */
export function Attached({ file, url }: { file: Omit<Attachment, "id">; url: string }) {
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
      return <video className="player" src={url} controls playsInline preload="metadata" aria-label={file.name} />;
    case "audio":
      return <audio className="player" src={url} controls preload="metadata" aria-label={file.name} />;
    case "download":
      return (
        <a className="chip" href={url} download={file.name}>
          {file.name} <span className="muted">{fileSize(file.size)}</span>
        </a>
      );
  }
}
