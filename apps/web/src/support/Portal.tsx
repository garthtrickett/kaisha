/** The customers' support page: sign in, ask for help, and follow the answers. */
import { MAX_MESSAGE_LENGTH, type SupportConfig, type SupportHome, type SupportRequest, type SupportThread } from "@kaisha/protocol";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Attached } from "../Attached";
import { RecordButton } from "../RecordButton";
import { AttachButton, UploadList, useUploads } from "../Uploads";
import { dayAndTime, tokenize, when } from "../format";
import { useHash } from "../useHash";
import { RequestError, api, type Draft } from "./api";

const REFRESH_MS = 5000;

export function Portal() {
  const [config, setConfig] = useState<SupportConfig>({ name: "Support", hint: "" });
  const [signedOut, setSignedOut] = useState(false);
  const [, page, arg] = useHash().split("/");
  useEffect(() => {
    api.config().then(
      (c) => {
        setConfig(c);
        document.title = c.name;
      },
      () => {},
    );
  }, []);
  const onSignedOut = useCallback(() => setSignedOut(true), []);

  if (page === "signin" && arg) {
    return (
      <Confirm
        name={config.name}
        token={arg}
        onDone={() => {
          setSignedOut(false);
          location.hash = "";
        }}
      />
    );
  }
  if (signedOut) return <SignIn name={config.name} />;
  if (page === "r" && arg) return <Thread key={arg} id={arg} config={config} onSignedOut={onSignedOut} />;
  return <Home config={config} onSignedOut={onSignedOut} />;
}

/** Loads something now, and again every few seconds while it's being looked at. */
function useFresh<T>(load: () => Promise<T>, onSignedOut: () => void) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Counts loads and sends, so an answer that was overtaken is dropped. */
  const latest = useRef(0);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      const mine = ++latest.current;
      load().then(
        (v) => {
          if (mine !== latest.current) return;
          setValue(v);
          setError(null);
        },
        (err: RequestError) => {
          if (err.status === 401) onSignedOut();
          else if (mine === latest.current) setError(err.message);
        },
      );
    };
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      latest.current++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load, onSignedOut]);

  const replace = (v: T) => {
    latest.current++;
    setValue(v);
  };
  return { value, error, replace };
}

const statusText = (r: SupportRequest): string => (r.status === "closed" ? "Closed" : r.waiting ? "Waiting for us" : "We replied");

function Home({ config, onSignedOut }: { config: SupportConfig; onSignedOut: () => void }) {
  const { value: home, error } = useFresh<SupportHome>(api.home, onSignedOut);
  if (!home) return <div className="center muted">{error ?? "Loading…"}</div>;
  const signOut = () => api.logout().then(onSignedOut, () => {});
  return (
    <div className="portal">
      <header className="pane-header">
        <span className="grow">{config.name}</span>
        <button className="link" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>
      <div className="scroll">
        <div className="portal-ask">
          <h1>Hi {home.name}, how can we help?</h1>
          <Write
            label="Your message"
            placeholder="Tell us what's happening"
            button="Send"
            rows={5}
            hint={config.hint}
            send={async (draft) => {
              const { request } = await api.ask(draft);
              location.hash = `#/r/${request.id}`;
            }}
          />
        </div>
        {home.requests.length > 0 && <h2 className="portal-heading">Your requests</h2>}
        {home.requests.map((r) => (
          <div key={r.id} className="inbox-row">
            <a href={`#/r/${r.id}`}>
              <span className="inbox-title">{r.subject}</span>
              <span className="muted inbox-preview">
                {statusText(r)} · {r.preview}
              </span>
            </a>
            <time className="muted small">{when(r.at)}</time>
          </div>
        ))}
      </div>
    </div>
  );
}

function Thread({ id, config, onSignedOut }: { id: string; config: SupportConfig; onSignedOut: () => void }) {
  const load = useCallback(() => api.thread(id), [id]);
  const { value: thread, error, replace } = useFresh<SupportThread>(load, onSignedOut);
  const [sending, setSending] = useState<Draft | null>(null);
  const messages = thread?.messages ?? [];
  const showSending = sending && !messages.some((m) => m.clientId === sending.clientId) ? sending : null;
  const end = useRef<HTMLDivElement>(null);
  const count = messages.length + (showSending ? 1 : 0);
  useLayoutEffect(() => {
    end.current?.scrollIntoView({ block: "end" }); // returns a promise in newer browsers, so it can't be the effect's result
  }, [count]);

  return (
    <div className="portal">
      <header className="pane-header">
        <a className="back always" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow conversation-title">{thread?.request.subject ?? config.name}</span>
        {thread && <span className="muted small">{statusText(thread.request)}</span>}
      </header>
      {!thread ? (
        <div className="muted empty">{error ?? "Loading…"}</div>
      ) : (
        <>
          <div className="scroll bubbles">
            {messages.map((m) => (
              <div key={m.id} className={`bubble ${m.mine ? "mine" : ""}`}>
                {m.body && <Text text={m.body} />}
                {m.attachments.map((a) => (
                  <Attached key={a.id} file={a} url={api.fileUrl(a)} />
                ))}
                {!m.body && !m.attachments.length && <div className="muted">File deleted</div>}
                <div className="small muted">
                  {!m.mine && `${m.author}, `}
                  {dayAndTime(m.createdAt)}
                </div>
              </div>
            ))}
            {showSending && (
              <div className="bubble mine">
                {showSending.body && <Text text={showSending.body} />}
                {showSending.attachments.map((a) => (
                  <Attached key={a.id} file={a} url={api.fileUrl(a)} />
                ))}
                <div className="small muted">Sending…</div>
              </div>
            )}
            <div ref={end} />
          </div>
          <div className="portal-reply">
            <Write
              label="Your reply"
              placeholder={thread.request.status === "closed" ? "Write here to reopen this" : "Write a reply"}
              button="Send"
              rows={2}
              hint={config.hint}
              send={async (draft) => {
                setSending(draft);
                try {
                  replace(await api.add(id, draft));
                } finally {
                  setSending(null);
                }
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}

function Write({
  label,
  placeholder,
  button,
  rows,
  hint,
  send,
}: {
  label: string;
  placeholder: string;
  button: string;
  rows: number;
  hint: string;
  send: (draft: Draft) => Promise<void>;
}) {
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The last text that failed to send. Sending it again unchanged can't post it twice. */
  const failed = useRef<Draft | null>(null);
  const { uploads, add, attachments, isUploading, remove, clear } = useUploads(api.upload, setError);
  const canSend = !busy && !isUploading && (body.trim() !== "" || attachments.length > 0);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = body.trim();
    if (!canSend) return;
    const last = failed.current;
    const isSame = last?.body === text && last.attachments.map((a) => a.id).join() === attachments.map((a) => a.id).join();
    const draft: Draft = isSame ? last : { clientId: crypto.randomUUID(), body: text, attachments };
    setBusy(true);
    setError(null);
    setBody("");
    try {
      await send(draft);
      failed.current = null;
      clear();
    } catch (err) {
      failed.current = draft;
      setBody((typed) => typed || text);
      setError((err as Error).message);
    }
    setBusy(false);
  };
  return (
    <form
      className="stack"
      onSubmit={submit}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        add(e.dataTransfer.files);
      }}
    >
      <textarea
        aria-label={label}
        placeholder={placeholder}
        rows={rows}
        maxLength={MAX_MESSAGE_LENGTH}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onPaste={(e) => {
          if (!e.clipboardData.files.length) return;
          e.preventDefault();
          add(e.clipboardData.files);
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && void submit()}
      />
      <UploadList uploads={uploads} onRemove={remove} />
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <span className="muted small grow">{hint}</span>
        <AttachButton onFiles={add} />
        <RecordButton onDone={(note) => add([note])} onProblem={setError} />
        <button className="primary" disabled={!canSend}>
          {busy ? "Sending…" : button}
        </button>
      </div>
    </form>
  );
}

/** Plain text with links. */
function Text({ text }: { text: string }) {
  return (
    <div className="body">
      {tokenize(text).map((t, i) =>
        t.kind === "link" ? (
          <a key={i} href={t.text} target="_blank" rel="noreferrer">
            {t.text}
          </a>
        ) : (
          t.text
        ),
      )}
    </div>
  );
}

function SignIn({ name }: { name: string }) {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.requestLink(email);
      setSentTo(email.trim());
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="center">
      <div className="login">
        <h1>{sentTo ? "Check your email" : name}</h1>
        {sentTo ? (
          <>
            <p className="muted">
              If we know {sentTo}, a sign-in link is on its way. It works once and expires in 15 minutes. If nothing comes,
              use the address we invited.
            </p>
            <button className="link" onClick={() => setSentTo(null)}>
              Use a different address
            </button>
          </>
        ) : (
          <form className="stack" onSubmit={submit}>
            <p className="muted">Sign in to ask for help or see our answers.</p>
            <input
              type="email"
              autoFocus
              autoComplete="email"
              aria-label="Email"
              placeholder="Your email address"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <button className="primary" disabled={!email.trim()}>
              Email me a sign-in link
            </button>
            {error && <p className="error">{error}</p>}
          </form>
        )}
      </div>
    </div>
  );
}

/** Opened from the email. A click is required because mail scanners pre-open links. */
function Confirm({ name, token, onDone }: { name: string; token: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = () => {
    setBusy(true);
    api.verify(token).then(onDone, (err: Error) => {
      setError(err.message);
      setBusy(false);
    });
  };
  return (
    <div className="center">
      <div className="login">
        <h1>{name}</h1>
        {error ? (
          <>
            <p className="error">{error}</p>
            <a href="#">Back to sign-in</a>
          </>
        ) : (
          <button className="primary" autoFocus disabled={busy} onClick={confirm}>
            Continue
          </button>
        )}
      </div>
    </div>
  );
}
