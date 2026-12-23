import { Suspense, lazy } from "react";
import type { EditorProps } from "./MarkdownEditor";
import { MentionArea } from "./MentionArea";

/** For when the real one can't be loaded, like after a deploy or offline. */
function PlainEditor({ client, value, onText, label, placeholder, className, autoFocus, onDone, onCancel, onLeave }: EditorProps) {
  return (
    <MentionArea
      client={client}
      list="below"
      rows={Math.max(6, value.split("\n").length + 1)}
      value={value}
      onText={onText}
      aria-label={label}
      placeholder={placeholder}
      className={className}
      autoFocus={autoFocus}
      onBlur={onLeave}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel?.();
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) onDone?.();
      }}
    />
  );
}

const load = () => import("./MarkdownEditor").catch(() => ({ default: PlainEditor }));
const Loaded = lazy(load);

/** Fetches it before anyone asks to write, so it's there at once. */
export const prepareEditor = (): void => void load();

export const LazyEditor = (props: EditorProps) => (
  <Suspense fallback={<div className="body">{props.value}</div>}>
    <Loaded {...props} />
  </Suspense>
);
