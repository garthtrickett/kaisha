import {
  channelTitle,
  isPending,
  itemKey,
  selectActiveChannel,
  selectAlert,
  selectOpenThreadParent,
  selectThread,
  type KaishaClient,
} from "@kaisha/client";
import type { Message } from "@kaisha/protocol";
import { useLayoutEffect, useRef } from "react";
import { CallButton, CallStrip } from "./Calls";
import { Composer } from "./Composer";
import { Row, Timeline, useTarget } from "./Messages";
import { useSelector } from "./useSelector";

type Props = { client: KaishaClient; onMakeIssue: (message: Message) => void };

export function ChannelPane({ client, onMakeIssue }: Props) {
  const channel = useSelector(client, selectActiveChannel);
  const title = useSelector(client, (s) => (channel ? channelTitle(s, channel) : ""));
  if (!channel) return <main className="pane" />;
  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow">{title}</span>
        <AlertSwitch client={client} channelId={channel.id} />
        <CallButton client={client} channel={channel} />
      </header>
      <CallStrip client={client} channelId={channel.id} />
      <Timeline
        key={channel.id}
        client={client}
        channelId={channel.id}
        empty="No messages yet. Say hello."
        threads
        onMakeIssue={onMakeIssue}
      />
      <Composer key={`composer:${channel.id}`} client={client} channelId={channel.id} placeholder={`Message ${title}`} />
    </main>
  );
}

/** Makes new messages here ring the user's phone. Only there for someone whose phone can be rung. */
function AlertSwitch({ client, channelId }: { client: KaishaClient; channelId: string }) {
  const on = useSelector(client, (s) => selectAlert(s, channelId));
  if (on === null) return null;
  return (
    <button
      className={`alert-switch ${on ? "on" : ""}`}
      aria-pressed={on}
      title={on ? "New messages here ring your phone" : "Ring my phone for new messages here"}
      onClick={() => client.setAlert(channelId, !on)}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M3.5 11.5h9c-1-1-1.3-2-1.3-4.5a3.2 3.2 0 0 0-6.4 0c0 2.5-.3 3.5-1.3 4.5z" />
        <path d="M6.8 13.8h2.4" />
      </svg>
      {on ? "Alerts on" : "Alerts off"}
    </button>
  );
}

export function ThreadPane({ client, onMakeIssue }: Props) {
  const parent = useSelector(client, selectOpenThreadParent);
  const replies = useSelector(client, (s) => (parent ? selectThread(s, parent.id) : []));
  const scroller = useRef<HTMLDivElement>(null);
  const last = replies[replies.length - 1];
  const lastIsMine = !!last && isPending(last);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && lastIsMine) el.scrollTop = el.scrollHeight;
  }, [last && itemKey(last), lastIsMine]);
  useTarget(client, replies);

  if (!parent) return null;
  return (
    <aside className="pane thread">
      <header className="pane-header">
        <span className="grow">Thread</span>
        <button className="icon" aria-label="Close thread" title="Close thread" onClick={() => client.closeThread()}>
          ×
        </button>
      </header>
      <div className="messages" ref={scroller}>
        <Row client={client} item={parent} onMakeIssue={onMakeIssue} />
        <div className="divider">
          {parent.replyCount} {parent.replyCount === 1 ? "reply" : "replies"}
        </div>
        {replies.map((m) => (
          <Row key={itemKey(m)} client={client} item={m} onMakeIssue={onMakeIssue} />
        ))}
      </div>
      <Composer
        key={parent.id}
        client={client}
        channelId={parent.channelId}
        parentId={parent.id}
        placeholder="Reply…"
      />
    </aside>
  );
}
