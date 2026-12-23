import {
  isPending,
  itemKey,
  selectActiveChannel,
  selectChannels,
  selectOpenThreadParent,
  selectThread,
  selectTimeline,
  type KaishaClient,
  type TimelineItem,
} from "@kaisha/client";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { useSelector } from "./useSelector";

type ClientProp = { client: KaishaClient };

export function App({ client }: ClientProp) {
  const status = useSelector(client, (s) => s.status);
  const signedIn = useSelector(client, (s) => s.me !== null);
  if (status === "loading") return <div className="center muted">Loading…</div>;
  if (status === "signed-out" || !signedIn) return <Login client={client} />;
  return <Workspace client={client} />;
}

function Login({ client }: ClientProp) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await client.devLogin(name);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="center">
      <form className="login" onSubmit={submit}>
        <h1>Kaisha</h1>
        <p className="muted">Development sign-in: pick a name.</p>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" />
        <button disabled={!name.trim()}>Sign in</button>
        {error && <p className="error">{error}</p>}
      </form>
    </div>
  );
}

function channelFromHash(): string | null {
  const m = /^#\/c\/(.+)$/.exec(location.hash);
  return m ? decodeURIComponent(m[1]!) : null;
}

function Workspace({ client }: ClientProp) {
  const channels = useSelector(client, selectChannels);
  const hasThread = useSelector(client, (s) => selectOpenThreadParent(s) !== null);

  // The URL hash picks the channel; fall back to #general.
  useEffect(() => {
    const open = () => {
      const fromHash = channelFromHash();
      const target =
        channels.find((c) => c.id === fromHash) ?? channels.find((c) => c.name === "general") ?? channels[0];
      if (target && target.id !== client.getState().activeChannelId) client.openChannel(target.id);
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, [client, channels]);

  return (
    <div className={`workspace ${hasThread ? "with-thread" : ""}`}>
      <Sidebar client={client} />
      <ChannelPane client={client} />
      {hasThread && <ThreadPane client={client} />}
    </div>
  );
}

function Sidebar({ client }: ClientProp) {
  const channels = useSelector(client, selectChannels);
  const activeId = useSelector(client, (s) => s.activeChannelId);
  const unread = useSelector(client, (s) => s.unread);
  const status = useSelector(client, (s) => s.status);
  const myName = useSelector(client, (s) => s.me?.name ?? "");

  const createChannel = async () => {
    const name = prompt("New channel name");
    if (!name) return;
    try {
      const channel = await client.createChannel(name);
      location.hash = `#/c/${channel.id}`;
    } catch (err) {
      alert((err as Error).message);
    }
  };

  return (
    <aside className="sidebar">
      <div className="brand">Kaisha</div>
      <div className="section">
        <span>Channels</span>
        <button className="icon" title="New channel" onClick={createChannel}>
          +
        </button>
      </div>
      <nav>
        {channels.map((c) => {
          const count = unread[c.id] ?? 0;
          return (
            <a
              key={c.id}
              href={`#/c/${c.id}`}
              className={`channel ${c.id === activeId ? "active" : ""} ${count ? "unread" : ""}`}
            >
              <span># {c.name}</span>
              {count > 0 && <span className="badge">{count}</span>}
            </a>
          );
        })}
      </nav>
      <div className="me">
        <span className={`dot ${status}`} title={status} />
        <span className="grow">{myName}</span>
        <button className="link" onClick={() => void client.logout()}>
          Sign out
        </button>
      </div>
    </aside>
  );
}

function ChannelPane({ client }: ClientProp) {
  const channel = useSelector(client, selectActiveChannel);
  if (!channel) return <main className="pane center muted">No channel selected</main>;
  return (
    <main className="pane">
      <header className="pane-header"># {channel.name}</header>
      <Timeline client={client} channelId={channel.id} />
      <Composer
        key={channel.id}
        placeholder={`Message #${channel.name}`}
        onSend={(body) => client.sendMessage(channel.id, body)}
      />
    </main>
  );
}

function ThreadPane({ client }: ClientProp) {
  const parent = useSelector(client, selectOpenThreadParent);
  const replies = useSelector(client, (s) => (parent ? selectThread(s, parent.id) : []));
  const users = useSelector(client, (s) => s.users);
  if (!parent) return null;
  return (
    <aside className="pane thread">
      <header className="pane-header">
        <span className="grow">Thread</span>
        <button className="icon" title="Close thread" onClick={() => client.closeThread()}>
          ×
        </button>
      </header>
      <div className="messages">
        <Row client={client} item={parent} author={users[parent.authorId]?.name} />
        <div className="divider">
          {parent.replyCount} {parent.replyCount === 1 ? "reply" : "replies"}
        </div>
        {replies.map((m) => (
          <Row key={itemKey(m)} client={client} item={m} author={users[m.authorId]?.name} />
        ))}
      </div>
      <Composer
        key={parent.id}
        placeholder="Reply…"
        onSend={(body) => client.sendMessage(parent.channelId, body, parent.id)}
      />
    </aside>
  );
}

function Timeline({ client, channelId }: ClientProp & { channelId: string }) {
  const items = useSelector(client, (s) => selectTimeline(s, channelId));
  const hasMore = useSelector(client, (s) => s.timelines[channelId]?.hasMore ?? false);
  const users = useSelector(client, (s) => s.users);
  const ref = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const heightBeforeOlder = useRef(0);
  const lastKey = items.length ? itemKey(items[items.length - 1]!) : null;
  const firstKey = items.length ? itemKey(items[0]!) : null;

  useEffect(() => {
    atBottom.current = true;
  }, [channelId]);

  // Follow new messages while the user is at the bottom.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [lastKey, channelId]);

  // Keep the visible messages in place when older ones are prepended.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !heightBeforeOlder.current) return;
    el.scrollTop += el.scrollHeight - heightBeforeOlder.current;
    heightBeforeOlder.current = 0;
  }, [firstKey]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (el.scrollTop < 80 && hasMore && !heightBeforeOlder.current) {
      heightBeforeOlder.current = el.scrollHeight;
      client.loadOlder(channelId).catch(() => (heightBeforeOlder.current = 0));
    }
  }, [client, channelId, hasMore]);

  return (
    <div className="messages" ref={ref} onScroll={onScroll}>
      {items.length === 0 && <div className="muted empty">No messages yet. Say hello.</div>}
      {items.map((m, i) => (
        <Row
          key={itemKey(m)}
          client={client}
          item={m}
          author={users[m.authorId]?.name}
          compact={continues(items[i - 1], m)}
          showReplies
        />
      ))}
    </div>
  );
}

const continues = (prev: TimelineItem | undefined, m: TimelineItem) =>
  !!prev && prev.authorId === m.authorId && m.createdAt - prev.createdAt < 5 * 60_000;

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const Row = memo(function Row({
  client,
  item,
  author,
  compact,
  showReplies,
}: ClientProp & { item: TimelineItem; author?: string; compact?: boolean; showReplies?: boolean }) {
  const pending = isPending(item) ? item : null;
  return (
    <div className={`message ${compact ? "compact" : ""} ${pending ? `pending ${pending.state}` : ""}`}>
      {!compact && (
        <div className="meta">
          <span className="author">{author ?? "Unknown"}</span>
          <time dateTime={new Date(item.createdAt).toISOString()}>{timeFmt.format(item.createdAt)}</time>
        </div>
      )}
      <div className="body">{item.body}</div>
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
      {!pending && showReplies && "replyCount" in item && (
        <button
          className={`link reply ${item.replyCount ? "" : "hover-only"}`}
          onClick={() => client.openThread(item.id)}
        >
          {item.replyCount
            ? `${item.replyCount} ${item.replyCount === 1 ? "reply" : "replies"}`
            : "Reply in thread"}
        </button>
      )}
    </div>
  );
});

function Composer({ placeholder, onSend }: { placeholder: string; onSend: (body: string) => void }) {
  const [body, setBody] = useState("");
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!body.trim()) return;
      onSend(body);
      setBody("");
    }
  };
  return (
    <div className="composer">
      <textarea
        autoFocus
        rows={Math.min(8, body.split("\n").length)}
        value={body}
        placeholder={placeholder}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
