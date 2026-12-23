import {
  contactTitle,
  selectConversation,
  selectConversations,
  selectSupportMessages,
  type KaishaClient,
  type PendingAnswer,
} from "@kaisha/client";
import { MAX_MESSAGE_LENGTH, refTo, type Attachment, type Conversation, type NewIssue, type SupportMessage } from "@kaisha/protocol";
import { useLayoutEffect, useRef, useState } from "react";
import { AgentTag } from "./AgentTag";
import { Attached } from "./Attached";
import { Body } from "./Body";
import { dayAndTime, when } from "./format";
import { MentionArea } from "./MentionArea";
import { MentionedIn } from "./MentionedIn";
import { toStored } from "./mentions";
import { RecordButton } from "./RecordButton";
import { CUSTOMERS_URL, SUPPORT_URL, supportUrl } from "./route";
import { AttachButton, UploadList, useUploads } from "./Uploads";
import { useSelector } from "./useSelector";

/** Every customer's requests. The whole team sees all of them. */
export function SupportPage({ client }: { client: KaishaClient }) {
  const all = useSelector(client, selectConversations);
  const hasCustomers = useSelector(client, (s) => Object.keys(s.contacts).length > 0);
  const [status, setStatus] = useState<"open" | "closed">("open");
  const shown = all.filter((c) => c.status === status);
  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow">Support</span>
        <div className="segmented">
          <button aria-pressed={status === "open"} onClick={() => setStatus("open")}>
            Open
          </button>
          <button aria-pressed={status === "closed"} onClick={() => setStatus("closed")}>
            Closed
          </button>
        </div>
      </header>
      {shown.length === 0 ? (
        <div className="muted empty">
          {status === "closed" ? (
            "Nothing closed yet."
          ) : hasCustomers ? (
            "No open requests."
          ) : (
            <>
              No open requests. <a href={CUSTOMERS_URL}>Add a customer</a> so they can ask for help.
            </>
          )}
        </div>
      ) : (
        <div className="scroll">
          {shown.map((c) => (
            <div key={c.id} className={`inbox-row ${c.waiting && c.status === "open" ? "unread" : ""}`}>
              <a href={supportUrl(c.id)}>
                {c.waiting && c.status === "open" && <span className="unread-dot" role="img" aria-label="Waiting for an answer" />}
                <span className="inbox-title">
                  {contactTitle(client.getState(), c.contactId)} {c.draft && <span className="agent-tag">reply ready</span>}
                </span>
                <span className="muted inbox-preview">{c.preview}</span>
              </a>
              <time className="muted small">{when(c.at)}</time>
            </div>
          ))}
        </div>
      )}
    </main>
  );
}

export function ConversationPage({
  client,
  id,
  onMakeIssue,
}: {
  client: KaishaClient;
  id: string;
  onMakeIssue: (draft: Partial<NewIssue>) => void;
}) {
  const conversation = useSelector(client, (s) => selectConversation(s, id));
  const contact = useSelector(client, (s) => (conversation ? s.contacts[conversation.contactId] : undefined));
  const title = useSelector(client, (s) => (conversation ? contactTitle(s, conversation.contactId) : "Support"));
  const messages = useSelector(client, (s) => selectSupportMessages(s, id));
  const loaded = useSelector(client, (s) => s.loadedConversations.includes(id));
  const end = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    end.current?.scrollIntoView({ block: "end" }); // returns a promise in newer browsers, so it can't be the effect's result
  }, [messages.length, loaded]);

  const makeIssue = () =>
    conversation &&
    onMakeIssue({
      title: conversation.subject,
      description: `From ${refTo({ kind: "person", id: conversation.contactId })}: ${refTo({ kind: "request", id })}`,
    });
  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back always" href={SUPPORT_URL} aria-label="Back">
          ‹
        </a>
        <span className="grow conversation-title">{title}</span>
        {conversation && (
          <>
            <button onClick={makeIssue}>Make issue</button>
            <button onClick={() => client.setConversationStatus(id, conversation.status === "open" ? "closed" : "open")}>
              {conversation.status === "open" ? "Close" : "Reopen"}
            </button>
          </>
        )}
      </header>
      {!conversation || !contact ? (
        <div className="muted empty">This request doesn't exist.</div>
      ) : (
        <>
          <div className="scroll conversation">
            <MentionedIn client={client} of={`request:${id}`} />
            {!loaded && <div className="muted empty">Loading…</div>}
            {messages.map((m) => (
              <SupportRow key={m.clientId} client={client} message={m} customer={contact.name} />
            ))}
            <div ref={end} />
          </div>
          <AnswerBox client={client} conversation={conversation} name={contact.name} emailed={contact.canSignIn} />
        </>
      )}
    </main>
  );
}

function SupportRow({
  client,
  message: m,
  customer,
}: {
  client: KaishaClient;
  message: SupportMessage | PendingAnswer;
  customer: string;
}) {
  const teammate = useSelector(client, (s) => s.users[m.authorId]);
  const drafter = useSelector(client, (s) => ("draftedBy" in m && m.draftedBy ? s.users[m.draftedBy]?.name : undefined));
  const pending = "state" in m ? m : null;
  const remove = (file: Attachment) =>
    confirm(`Delete ${file.name} for good? ${m.kind === "note" ? "The team" : `The team and ${customer}`} won't be able to open it any more.`) &&
    void client.deleteSupportFile(file).catch((err: Error) => client.notify(err.message));
  return (
    <div className={`message support-${m.kind} ${pending ? `pending ${pending.state}` : ""}`}>
      <div className="meta">
        <span className="author">{m.kind === "customer" ? customer : (teammate?.name ?? "Unknown")}</span>
        <AgentTag client={client} user={teammate} />
        {m.kind === "note" && <span className="chip">Note, team only</span>}
        {drafter && <span className="muted small">drafted by {drafter}</span>}
        <time dateTime={new Date(m.createdAt).toISOString()}>{dayAndTime(m.createdAt)}</time>
      </div>
      {m.body && <Body client={client} text={m.body} />}
      {m.attachments.map((a) => (
        <div key={a.id} className="support-file">
          <Attached file={a} url={client.fileUrl(a)} />
          {!pending && (
            <button className="link small" aria-label={`Delete ${a.name}`} onClick={() => remove(a)}>
              Delete file
            </button>
          )}
        </div>
      ))}
      {!m.body && !m.attachments.length && <div className="body muted">File deleted</div>}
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
    </div>
  );
}

/** Unsent text per conversation, so looking elsewhere doesn't lose it. */
const drafts = new Map<string, string>();

function AnswerBox({
  client,
  conversation,
  name,
  emailed,
}: {
  client: KaishaClient;
  conversation: Conversation;
  name: string;
  emailed: boolean;
}) {
  const { id, draft } = conversation;
  const drafter = useSelector(client, (s) => s.users[draft?.authorId ?? ""]?.name ?? "Someone");
  const form = useRef<HTMLFormElement>(null);
  /** The text being written started as the draft, so sending it settles the draft. */
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<"reply" | "note">("reply");
  const [text, setTextState] = useState(() => drafts.get(id) ?? "");
  const setText = (value: string) => {
    drafts.set(id, value);
    setTextState(value);
  };
  const problem = (message: string) => client.notify(message);
  const { uploads, add, attachments, isUploading, remove, clear } = useUploads((file) => client.upload(file), problem);
  const canSend = !isUploading && (text.trim() !== "" || attachments.length > 0);
  const send = () => {
    if (!canSend) return;
    client.answer(id, kind, kind === "note" ? toStored(client.getState(), text) : text, kind === "reply" && editing && draft !== null, attachments);
    clear();
    setEditing(false);
    setText("");
    setKind("reply");
  };
  const placeholder =
    kind === "note"
      ? `Note for the team. ${name} can't see it.`
      : `Reply to ${name}. ${emailed ? "They get it by email too." : "They can't sign in, so they won't see it."}`;
  const edit = () => {
    if (!draft || (text.trim() && !confirm("Replace what you've written?"))) return;
    setKind("reply");
    setText(draft.body);
    setEditing(true);
    form.current?.querySelector("textarea")?.focus();
  };
  return (
    <form
      ref={form}
      className={`answer ${kind}`}
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        add(e.dataTransfer.files);
      }}
    >
      {draft && !editing && (
        <div className="draft">
          <div className="small muted">
            {drafter} suggests this reply to {name}
            {conversation.waiting && draft.createdAt < conversation.at && ". It was written before their latest message."}
          </div>
          <Body client={client} text={draft.body} />
          <div className="row">
            <button type="button" className="primary" onClick={() => client.answer(id, "reply", draft.body, true)}>
              Send to {name}
            </button>
            <button type="button" onClick={edit}>
              Edit
            </button>
            <button type="button" onClick={() => client.discardDraft(id)}>
              Discard
            </button>
          </div>
        </div>
      )}
      <UploadList uploads={uploads} onRemove={remove} />
      <MentionArea
        client={client}
        suggest={kind === "note"}
        list="above"
        aria-label={kind === "note" ? "Note" : "Reply"}
        placeholder={placeholder}
        rows={3}
        maxLength={MAX_MESSAGE_LENGTH}
        value={text}
        onText={setText}
        onPaste={(e) => {
          if (!e.clipboardData.files.length) return;
          e.preventDefault();
          add(e.clipboardData.files);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="row between">
        <div className="segmented">
          <button type="button" aria-pressed={kind === "reply"} onClick={() => setKind("reply")}>
            Reply
          </button>
          <button type="button" aria-pressed={kind === "note"} onClick={() => setKind("note")}>
            Note
          </button>
        </div>
        <div className="row">
          <AttachButton onFiles={add} />
          <RecordButton onDone={(note) => add([note])} onProblem={problem} />
          <button className="primary" title="Send (Ctrl or ⌘ + Enter)" disabled={!canSend}>
            {kind === "note" ? "Add note" : "Send reply"}
          </button>
        </div>
      </div>
    </form>
  );
}
