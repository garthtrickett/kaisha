/** Message rows and the scrolling timeline, shared by channels, threads and issue comments. */
import { isPending, itemKey, selectTimeline, type KaishaClient, type TimelineItem } from "@kaisha/client";
import type { Attachment, Message } from "@kaisha/protocol";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentTag } from "./AgentTag";
import { Body } from "./Body";
import { fileSize } from "./format";
import { useSelector } from "./useSelector";

const REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "✅"];

type RowOptions = {
  /** Offer replying in a thread. */
  threads?: boolean;
  onMakeIssue?: (message: Message) => void;
};

/** Scrolls to a linked message once it's on screen, and flashes it. */
export function useTarget(client: KaishaClient, items: readonly TimelineItem[], onFound?: () => void): void {
  const targetId = useSelector(client, (s) => s.targetId);
  useEffect(() => {
    if (!targetId || !items.some((i) => !isPending(i) && i.id === targetId)) return;
    const el = document.getElementById(`m-${targetId}`);
    if (!el) return;
    onFound?.();
    el.scrollIntoView({ block: "center" });
    el.animate([{ background: "var(--flash)" }, { background: "transparent" }], { duration: 2000, easing: "ease-in" });
    client.clearTarget();
  }, [client, targetId, items, onFound]);
}

const continues = (prev: TimelineItem | undefined, m: TimelineItem) =>
  !!prev && prev.authorId === m.authorId && m.createdAt - prev.createdAt < 5 * 60_000;

const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayOf = (m: TimelineItem | undefined) => m && new Date(m.createdAt).toDateString();

export function Timeline({
  client,
  channelId,
  empty,
  ...options
}: { client: KaishaClient; channelId: string; empty: string } & RowOptions) {
  const items = useSelector(client, (s) => selectTimeline(s, channelId));
  const loaded = useSelector(client, (s) => s.timelines[channelId] !== undefined);
  const hasMore = useSelector(client, (s) => s.timelines[channelId]?.hasMore ?? false);
  const ref = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const heightBeforeOlder = useRef(0);
  const last = items[items.length - 1];
  const firstKey = items[0] && itemKey(items[0]);

  // Follow new messages while the user is at the bottom, and always follow their own.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && (atBottom.current || (last && isPending(last)))) el.scrollTop = el.scrollHeight;
  }, [last && itemKey(last), channelId]);

  // Stay at the bottom when content grows: images loading, reactions, a resized composer.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, []);

  // Keep the visible messages in place when older ones are added above.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !heightBeforeOlder.current) return;
    el.scrollTop += el.scrollHeight - heightBeforeOlder.current;
    heightBeforeOlder.current = 0;
  }, [firstKey]);

  useTarget(
    client,
    items,
    useCallback(() => (atBottom.current = false), []),
  );

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (el.scrollTop < 200 && hasMore && !heightBeforeOlder.current) {
      heightBeforeOlder.current = el.scrollHeight;
      client.loadOlder(channelId).catch(() => (heightBeforeOlder.current = 0));
    }
  };

  return (
    <div className="messages" ref={ref} onScroll={onScroll}>
      <div>
        {loaded && items.length === 0 && <div className="muted empty">{empty}</div>}
        {items.map((m, i) => {
          const newDay = dayOf(m) !== dayOf(items[i - 1]);
          return (
            <div key={itemKey(m)}>
              {newDay && <div className="day">{dayFmt.format(m.createdAt)}</div>}
              <Row client={client} item={m} compact={!newDay && continues(items[i - 1], m)} {...options} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const Row = memo(function Row({
  client,
  item,
  compact,
  threads,
  onMakeIssue,
}: { client: KaishaClient; item: TimelineItem; compact?: boolean } & RowOptions) {
  const author = useSelector(client, (s) => s.users[item.authorId]);
  const myId = useSelector(client, (s) => s.me?.id);
  const [editing, setEditing] = useState(false);
  const pending = isPending(item) ? item : null;
  const message = isPending(item) ? null : item;
  const live = message && !message.deletedAt ? message : null;
  const mentionsMe = !!live && !!myId && live.mentions.includes(myId);

  return (
    <div
      id={message ? `m-${message.id}` : undefined}
      tabIndex={-1} // on touch screens, tapping a message focuses it, which shows its actions
      className={`message ${compact ? "compact" : ""} ${pending ? `pending ${pending.state}` : ""} ${mentionsMe ? "for-me" : ""}`}
    >
      {!compact && (
        <div className="meta">
          <span className="author">{author?.name ?? "Unknown"}</span>
          <AgentTag client={client} user={author} />
          <time dateTime={new Date(item.createdAt).toISOString()}>{timeFmt.format(item.createdAt)}</time>
        </div>
      )}
      {message?.deletedAt ? (
        <div className="body muted">Message deleted</div>
      ) : editing && live ? (
        <EditBox
          text={live.body}
          onDone={(text) => {
            setEditing(false);
            if (text !== null) client.editMessage(live.id, text);
          }}
        />
      ) : (
        <>
          {item.body && <Body client={client} text={item.body} />}
          {live?.editedAt && <span className="edited">edited</span>}
          {item.attachments.map((a) => (
            <File key={a.id} attachment={a} url={client.fileUrl(a)} />
          ))}
        </>
      )}
      {pending?.state === "failed" && (
        <div className="send-error">
          Not sent: {pending.error}{" "}
          <button className="link" onClick={() => client.retrySend(pending.clientId)}>
            Retry
          </button>{" "}
          <button className="link" onClick={() => client.discardSend(pending.clientId)}>
            Discard
          </button>
        </div>
      )}
      {live && live.reactions.length > 0 && (
        <div className="reactions">
          {live.reactions.map((r) => {
            const mine = !!myId && r.userIds.includes(myId);
            return (
              <button
                key={r.emoji}
                className={mine ? "mine" : ""}
                aria-pressed={mine}
                title={r.userIds.map((id) => client.getState().users[id]?.name).join(", ")}
                onClick={() => client.react(live.id, r.emoji, !mine)}
              >
                {r.emoji} {r.userIds.length}
              </button>
            );
          })}
        </div>
      )}
      {threads && message && message.replyCount > 0 && (
        <button className="link reply" onClick={() => client.openThread(message.id)}>
          {message.replyCount} {message.replyCount === 1 ? "reply" : "replies"}
        </button>
      )}
      {live && !editing && (
        <div className="actions">
          {REACTIONS.map((emoji) => (
            <button
              key={emoji}
              aria-label={`React ${emoji}`}
              onClick={() =>
                client.react(live.id, emoji, !live.reactions.some((r) => r.emoji === emoji && r.userIds.includes(myId!)))
              }
            >
              {emoji}
            </button>
          ))}
          {threads && <button onClick={() => client.openThread(live.id)}>Reply</button>}
          {onMakeIssue && <button onClick={() => onMakeIssue(live)}>Make issue</button>}
          {live.authorId === myId && (
            <>
              <button onClick={() => setEditing(true)}>Edit</button>
              <button onClick={() => confirm("Delete this message?") && client.deleteMessage(live.id)}>Delete</button>
            </>
          )}
        </div>
      )}
    </div>
  );
});

function EditBox({ text, onDone }: { text: string; onDone: (text: string | null) => void }) {
  const [value, setValue] = useState(text);
  return (
    <div className="edit-box">
      <textarea
        autoFocus
        aria-label="Edit message"
        rows={Math.min(10, value.split("\n").length)}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onFocus={(e) => e.target.setSelectionRange(value.length, value.length)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.stopPropagation();
            onDone(null);
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onDone(value);
          }
        }}
      />
      <button className="link" onClick={() => onDone(value)}>
        Save
      </button>{" "}
      <button className="link" onClick={() => onDone(null)}>
        Cancel
      </button>
    </div>
  );
}

function File({ attachment: a, url }: { attachment: Attachment; url: string }) {
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(a.type)) {
    return (
      <a className="image" href={url} target="_blank" rel="noreferrer">
        <img src={url} alt={a.name} loading="lazy" />
      </a>
    );
  }
  return (
    <a className="chip" href={url} download={a.name}>
      {a.name} <span className="muted">{fileSize(a.size)}</span>
    </a>
  );
}
