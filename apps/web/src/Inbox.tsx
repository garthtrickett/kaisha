import { channelTitle, selectInbox, type KaishaClient, type State } from "@kaisha/client";
import { ISSUE_PREFIX, lineNaming, wordsOf, type InboxItem } from "@kaisha/protocol";
import { useState } from "react";
import { when } from "./format";
import { useShortcut } from "./Issues";
import { readable } from "./mentions";
import { CODE_URL, channelUrl, issueUrl, mailUrl, resourceUrl, supportUrl } from "./route";
import { useSelector } from "./useSelector";

/** How an item reads in the list and where it leads. */
function describe(s: State, item: InboxItem): { title: string; preview: string; url: string } {
  /** The line that names the user. Empty if it's gone by now. */
  const naming = (text: string) => (s.me ? readable(s, lineNaming(text, s.me)) : "");
  if ("actorId" in item && !("channelId" in item)) {
    const { resourceId } = item.cause;
    const resource = s.resources[resourceId];
    return { title: `${s.users[item.actorId]?.name ?? "Someone"} mentioned you in ${resource?.title ?? "a resource"}`, preview: naming(resource?.body ?? ""), url: resourceUrl(resourceId) };
  }
  if (!("channelId" in item)) {
    if (item.cause.kind === "support") {
      return { title: item.cause.title, preview: item.cause.preview, url: supportUrl(item.cause.conversationId) };
    }
    if (item.cause.kind === "main") {
      const { repo, title, by, url } = item.cause;
      return { title: `The main branch is broken in ${repo}`, preview: `${title} · ${by}`, url };
    }
    if (item.cause.kind === "checks") {
      const { branch, repo, issueNumber, problem } = item.cause;
      const about = Object.values(s.issues).find((i) => i.number === issueNumber);
      const title = problem === "tests" ? `Tests failed on ${branch}` : `${branch} conflicts with the main branch`;
      return { title, preview: about ? `${ISSUE_PREFIX}-${about.number} ${about.title} · ${repo}` : repo, url: about ? issueUrl(about.number) : CODE_URL };
    }
    const { from, subject, preview, mailThreadId } = item.cause;
    return { title: from, preview: [subject, preview].filter(Boolean).join(" · "), url: mailUrl(mailThreadId) };
  }
  const who = s.users[item.actorId]?.name ?? "Someone";
  const issue = Object.values(s.issues).find((i) => i.channelId === item.channelId);
  const channel = s.channels[item.channelId];
  const { cause } = item;
  const messageId = cause.kind === "message" ? cause.messageId : undefined;
  const url = issue ? issueUrl(issue.number, messageId) : channelUrl(item.channelId, messageId);
  if (cause.kind === "assigned") {
    return { title: `${who} assigned you ${ISSUE_PREFIX}-${issue?.number}`, preview: issue?.title ?? "", url };
  }

  if (cause.kind === "named") {
    return { title: `${who} mentioned you in ${ISSUE_PREFIX}-${issue?.number} ${issue?.title ?? ""}`, preview: naming(issue?.description ?? ""), url };
  }

  const message = s.messages[cause.messageId];
  const preview = message?.deletedAt
    ? "Message deleted"
    : message ? readable(s, wordsOf(message)) : "";
  if (cause.reason === "dm") return { title: who, preview, url };
  const place = issue
    ? `${ISSUE_PREFIX}-${issue.number} ${issue.title}`
    : channel?.members
      ? "your conversation"
      : channel && channelTitle(s, channel);
  const did = { mention: "mentioned you in", reply: "replied in", comment: "commented on" }[cause.reason];
  return { title: `${who} ${did} ${place}`, preview, url };
}

const focusRow = (id: string | undefined) => document.querySelector<HTMLElement>(`[data-inbox="${id}"]`)?.focus();

export function InboxPage({ client }: { client: KaishaClient }) {
  const items = useSelector(client, selectInbox);
  const [cursorId, setCursorId] = useState<string | null>(null);
  const [lastDone, setLastDone] = useState<InboxItem | null>(null);
  const cursor = Math.max(0, items.findIndex((i) => i.id === cursorId));
  const selected = items[cursor];

  const finish = (item: InboxItem) => {
    const at = items.indexOf(item);
    const next = items[at + 1] ?? items[at - 1];
    setCursorId(next?.id ?? null);
    focusRow(next?.id);
    client.updateInbox(item, "done");
    setLastDone(item);
  };
  const undo = () => {
    if (!lastDone) return;
    client.updateInbox(lastDone, lastDone.state);
    setCursorId(lastDone.id);
    setLastDone(null);
  };

  useShortcut((k) => {
    const step = k === "j" || k === "ArrowDown" ? 1 : k === "k" || k === "ArrowUp" ? -1 : 0;
    // Real focus, so Enter opens the row like any other link.
    if (step) focusRow(items[Math.max(0, Math.min(cursor + step, items.length - 1))]?.id);
    else if (k === "e" && selected) finish(selected);
    else if (k === "u" && selected) client.updateInbox(selected, selected.state === "unread" ? "read" : "unread");
    else if (k === "z") undo();
    else return false;
    return true;
  });

  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow">Inbox</span>
        {lastDone && (
          <button title="Undo (Z)" onClick={undo}>
            Undo done
          </button>
        )}
      </header>
      {items.length === 0 ? (
        <div className="muted empty">
          Nothing needs you. Direct messages, mentions, replies, email, support requests and your issues show up here.
        </div>
      ) : (
        <div className="scroll">
          {items.map((i) => (
            <InboxRow
              key={i.id}
              client={client}
              item={i}
              selected={i === selected}
              onSelect={() => setCursorId(i.id)}
              onDone={() => finish(i)}
            />
          ))}
        </div>
      )}
    </main>
  );
}

function InboxRow({
  client,
  item,
  selected,
  onSelect,
  onDone,
}: {
  client: KaishaClient;
  item: InboxItem;
  selected: boolean;
  onSelect: () => void;
  onDone: () => void;
}) {
  const { title, preview, url } = useSelector(client, (s) => describe(s, item));
  return (
    <div className={`inbox-row ${item.state} ${selected ? "selected" : ""}`} onMouseMove={selected ? undefined : onSelect}>
      <a href={url} data-inbox={item.id} onFocus={onSelect}>
        {item.state === "unread" && <span className="unread-dot" role="img" aria-label="Unread" />}
        <span className="inbox-title">{title}</span>
        <span className="muted inbox-preview">{preview}</span>
      </a>
      <time className="muted small">{when(item.at)}</time>
      <button title="Done (E)" onClick={onDone}>
        Done
      </button>
    </div>
  );
}
