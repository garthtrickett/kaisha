import { ApiError, selectMailItem, type KaishaClient } from "@kaisha/client";
import type { MailMessage, MailThread } from "@kaisha/protocol";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Attached } from "./Attached";
import { Body } from "./Body";
import { emailPage, hasRemoteImages, replyRecipients, replySubject, splitAddresses, when } from "./format";
import { useShortcut } from "./Issues";
import { INBOX_URL, MAIL_URL, mailUrl } from "./route";
import { useSelector } from "./useSelector";

/** All email, newest first. */
export function MailPage({ client, onNew }: { client: KaishaClient; onNew: () => void }) {
  const revision = useSelector(client, (s) => s.mailRevision);
  const [threads, setThreads] = useState<readonly MailThread[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const fail = (err: Error) => client.notify(err.message);

  useEffect(() => {
    let current = true;
    client.mailThreads().then((page) => {
      if (!current) return;
      setThreads(page.threads);
      setHasMore(page.hasMore);
    }, fail);
    return () => {
      current = false;
    };
  }, [client, revision]);

  const more = () =>
    client.mailThreads(threads?.[threads.length - 1]?.at).then((page) => {
      setThreads([...(threads ?? []), ...page.threads]);
      setHasMore(page.hasMore);
    }, fail);

  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow">Email</span>
        <button className="primary" onClick={onNew}>
          New email
        </button>
      </header>
      {threads === null || threads.length === 0 ? (
        <div className="muted empty">{threads ? "No email yet." : "Loading…"}</div>
      ) : (
        <div className="scroll">
          {threads.map((t) => (
            <div key={t.id} className={`inbox-row ${t.unread ? "unread" : ""}`}>
              <a href={mailUrl(t.id)}>
                {t.unread && <span className="unread-dot" role="img" aria-label="Unread" />}
                <span className="inbox-title">
                  {t.from} {t.count > 1 && <span className="muted">{t.count}</span>}
                </span>
                <span className="muted inbox-preview">{[t.subject, t.preview].filter(Boolean).join(" · ")}</span>
              </a>
              <time className="muted small">{when(t.at)}</time>
            </div>
          ))}
          {hasMore && (
            <div className="empty">
              <button onClick={() => void more()}>Show older</button>
            </div>
          )}
        </div>
      )}
    </main>
  );
}

export function MailThreadPage({ client, threadId }: { client: KaishaClient; threadId: string }) {
  const messages = useSelector(client, (s) => s.mail[threadId]);
  const item = useSelector(client, (s) => selectMailItem(s, threadId));
  const [answering, setAnswering] = useState<"one" | "all" | null>(null);
  const last = messages?.[messages.length - 1];
  const mine = useSelector(client, (s) => s.mailbox) ?? "";
  // Where Back leads: decided on arrival, since finishing the item would change it.
  const [cameFromInbox] = useState(item !== null);

  const finish = () => {
    if (item) client.updateInbox(item, "done");
    location.hash = INBOX_URL;
  };
  useShortcut((k) => {
    if (k === "e" && item) finish();
    else if (k === "r" && last) setAnswering("one");
    else if (k === "a" && last) setAnswering("all");
    else return false;
    return true;
  });

  const everyone = last && replyRecipients(last, mine, true);
  const recipients = last && replyRecipients(last, mine, answering === "all");
  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back always" href={cameFromInbox ? INBOX_URL : MAIL_URL} aria-label="Back">
          ‹
        </a>
        <span className="grow">Email</span>
        {item && (
          <button title="Done (E)" onClick={finish}>
            Done
          </button>
        )}
      </header>
      {!messages || !last ? (
        <div className="muted empty">{messages ? "This email isn't here any more." : "Loading…"}</div>
      ) : (
        <div className="scroll mail">
          <h1>{messages[0]!.subject || "(no subject)"}</h1>
          {messages.map((m) => (
            <Message key={m.id} client={client} message={m} startOpen={m === last || (!m.seen && !m.outgoing)} />
          ))}
          {answering && recipients ? (
            <MailForm
              key={answering}
              client={client}
              initial={{ ...recipients, subject: replySubject(last.subject), replyToId: last.id }}
              onClose={() => setAnswering(null)}
            />
          ) : (
            <div className="row">
              <button title="Reply (R)" onClick={() => setAnswering("one")}>
                Reply
              </button>
              {everyone && everyone.to.length + everyone.cc.length > 1 && (
                <button title="Reply all (A)" onClick={() => setAnswering("all")}>
                  Reply all
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </main>
  );
}

function Message({ client, message: m, startOpen }: { client: KaishaClient; message: MailMessage; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [images, setImages] = useState(false);
  const people = [...m.to, ...m.cc].map((a) => a.name || a.address).join(", ");
  return (
    <article className="mail-message">
      <button className="mail-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="author">{m.from.name || m.from.address}</span>
        <span className="muted grow">{open ? m.from.name && m.from.address : m.text.slice(0, 200)}</span>
        <time className="muted small">{when(m.at)}</time>
      </button>
      {open && (
        <>
          {people && <p className="muted small">To {people}</p>}
          {m.html && !images && hasRemoteImages(m.html) && (
            <div className="row small">
              <button onClick={() => setImages(true)}>Show images</button>
              <span className="muted">Hidden, because they tell the sender you opened this.</span>
            </div>
          )}
          {m.html ? <EmailFrame html={m.html} images={images} /> : <Body client={client} text={m.text} />}
          {m.attachments.length > 0 && (
            <div className="row">
              {m.attachments.map((a, i) => (
                // Only pictures: Gmail hands over a whole file at a time, which players can't work with.
                <Attached key={i} file={{ ...a, type: /^image\//.test(a.type) ? a.type : "", state: "ready", transcript: null }} url={client.mailAttachmentUrl(m, i)} />
              ))}
            </div>
          )}
        </>
      )}
    </article>
  );
}

const MEASURING = 80;

/** An email's own HTML. Without "allow-scripts" nothing in it can run; same-origin only lets us measure its height. */
function EmailFrame({ html, images }: { html: string; images: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(MEASURING);
  const watcher = useRef<ResizeObserver | null>(null);
  useEffect(() => () => watcher.current?.disconnect(), []);

  /** Measured at one fixed height: an email as tall as its window would otherwise grow with it forever. */
  const measure = () => {
    const el = frame.current;
    const body = el?.contentDocument?.body;
    if (!el || !body) return;
    el.style.height = `${MEASURING}px`;
    const needed = body.scrollHeight;
    el.style.height = "100%";
    setHeight(Math.min(20_000, needed));
  };
  const onLoad = () => {
    const body = frame.current?.contentDocument?.body;
    watcher.current?.disconnect();
    if (!body) return;
    watcher.current = new ResizeObserver(measure);
    watcher.current.observe(body);
  };
  return (
    <div style={{ height }}>
      <iframe
        ref={frame}
        title="Email content"
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={emailPage(html, images)}
        style={{ height: "100%" }}
        onLoad={onLoad}
      />
    </div>
  );
}

type Draft = { to: string[]; cc: string[]; subject: string; replyToId: string | null };

function MailForm({ client, initial, onClose }: { client: KaishaClient; initial: Draft; onClose: () => void }) {
  const [to, setTo] = useState(initial.to.join(", "));
  const [cc, setCc] = useState(initial.cc.join(", "));
  const [subject, setSubject] = useState(initial.subject);
  const [body, setBody] = useState("");
  const [state, setState] = useState<"writing" | "sending">("writing");
  const [error, setError] = useState<string | null>(null);
  const mine = useSelector(client, (s) => s.mailbox);
  /** Kept while the outcome is unknown, so pressing Send again can't send twice. */
  const clientId = useRef(crypto.randomUUID());

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (state === "sending" || !body.trim() || !to.trim()) return;
    setState("sending");
    setError(null);
    try {
      await client.sendMail({
        clientId: clientId.current,
        to: splitAddresses(to),
        cc: splitAddresses(cc),
        subject,
        body,
        replyToId: initial.replyToId,
      });
      client.notify("Email sent");
      onClose();
    } catch (err) {
      const known = err instanceof ApiError && err.status < 500;
      // 409: it may have gone out. They've been told, so sending again is their choice and a new email.
      if (known && err.status === 409) clientId.current = crypto.randomUUID();
      setError(known ? err.message : "Can't reach Kaisha. Press Send to try again; it won't go out twice.");
      setState("writing");
    }
  };
  const reply = initial.replyToId !== null;
  return (
    <form
      className="mail-form stack"
      onSubmit={send}
      onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && void send()}
    >
      <input autoFocus={!reply} aria-label="To" placeholder="To" inputMode="email" value={to} onChange={(e) => setTo(e.target.value)} />
      <input aria-label="Cc" placeholder="Cc" inputMode="email" value={cc} onChange={(e) => setCc(e.target.value)} />
      {!reply && <input aria-label="Subject" placeholder="Subject" value={subject} onChange={(e) => setSubject(e.target.value)} />}
      <textarea autoFocus={reply} aria-label="Message" placeholder="Write your email" rows={8} value={body} onChange={(e) => setBody(e.target.value)} />
      {error && <p className="error">{error}</p>}
      <div className="row end">
        <span className="muted small grow">From {mine}</span>
        <button type="button" onClick={onClose}>
          Discard
        </button>
        <button className="primary" disabled={state === "sending" || !body.trim() || !to.trim()}>
          {state === "sending" ? "Sending…" : "Send"}
        </button>
      </div>
    </form>
  );
}

export function NewMailDialog({ client, onClose }: { client: KaishaClient; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} aria-label="New email" onClose={onClose}>
      <h2>New email</h2>
      <MailForm client={client} initial={{ to: [], cc: [], subject: "", replyToId: null }} onClose={() => ref.current?.close()} />
    </dialog>
  );
}
