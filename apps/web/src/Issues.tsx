import { selectIssue, selectIssues, selectTeam, type KaishaClient } from "@kaisha/client";
import {
  ISSUE_PREFIX,
  IssuePriority,
  IssueStatus,
  type Issue,
  type IssuePatch,
  type NewIssue,
} from "@kaisha/protocol";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { IssueCode } from "./Code";
import { Composer } from "./Composer";
import { LazyEditor } from "./LazyEditor";
import { Markdown } from "./Markdown";
import { MentionArea } from "./MentionArea";
import { MentionedIn } from "./MentionedIn";
import { toStored, toTyped } from "./mentions";
import { Timeline } from "./Messages";
import { ISSUES_URL, channelUrl, issueUrl } from "./route";
import { useSelector } from "./useSelector";

const STATUS_LABEL: Record<IssueStatus, string> = {
  backlog: "Backlog",
  todo: "To do",
  in_progress: "In progress",
  done: "Done",
  canceled: "Canceled",
};
const PRIORITY_LABEL: Record<IssuePriority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority",
};
/** Work in hand first. */
const LIST_ORDER: readonly IssueStatus[] = ["in_progress", "todo", "backlog", "done", "canceled"];

const key = (issue: Issue) => `${ISSUE_PREFIX}-${issue.number}`;

const isTyping = (e: globalThis.KeyboardEvent) =>
  e.metaKey ||
  e.ctrlKey ||
  e.altKey ||
  (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, dialog, [contenteditable=true]") !== null);

/** Single-key shortcuts, ignored while typing. The handler returns true for keys it used. */
export function useShortcut(handler: (key: string) => boolean): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!isTyping(e) && latest.current(e.key)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export function IssuesPage({ client, onNew }: { client: KaishaClient; onNew: () => void }) {
  const issues = useSelector(client, selectIssues);
  const users = useSelector(client, (s) => s.users);
  const myId = useSelector(client, (s) => s.me?.id);
  const [view, setView] = useState(() => (localStorage.getItem("issues-view") === "board" ? "board" : "list"));
  const [filter, setFilter] = useState("");
  const [mine, setMine] = useState(false);
  const [cursor, setCursor] = useState(0);

  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = issues.filter((i) => {
    if (mine && i.assigneeId !== myId) return false;
    const text = `${key(i)} ${i.title} ${i.labels.join(" ")} ${users[i.assigneeId ?? ""]?.name ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  const groups = LIST_ORDER.map((status) => ({ status, issues: shown.filter((i) => i.status === status) })).filter(
    (g) => g.issues.length > 0,
  );
  const ordered = groups.flatMap((g) => g.issues);
  const selected = ordered[Math.min(cursor, ordered.length - 1)];

  useShortcut((k) => {
    const step = k === "j" || k === "ArrowDown" ? 1 : k === "k" || k === "ArrowUp" ? -1 : 0;
    if (view !== "list" || !step) return false;
    const next = Math.max(0, Math.min(cursor + step, ordered.length - 1));
    setCursor(next);
    // Real focus, so Enter opens the row like any other link.
    document.querySelector<HTMLElement>(`[data-issue="${ordered[next]?.id}"]`)?.focus();
    return true;
  });

  const show = (v: "list" | "board") => {
    localStorage.setItem("issues-view", v);
    setView(v);
  };

  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow">Issues</span>
        <button className="primary" title="New issue (C)" onClick={onNew}>
          New issue
        </button>
      </header>
      <div className="toolbar">
        <input
          type="search"
          placeholder="Filter by title, label or person"
          aria-label="Filter issues"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <label>
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Mine
        </label>
        <span className="segmented">
          <button aria-pressed={view === "list"} onClick={() => show("list")}>
            List
          </button>
          <button aria-pressed={view === "board"} onClick={() => show("board")}>
            Board
          </button>
        </span>
      </div>
      {shown.length === 0 ? (
        <div className="muted empty">{issues.length ? "No issues match." : "No issues yet. Press C to add the first."}</div>
      ) : view === "list" ? (
        <div className="scroll">
          {groups.map((g) => (
            <section key={g.status}>
              <h2 className="group">
                <StatusDot status={g.status} /> {STATUS_LABEL[g.status]} <span className="muted">{g.issues.length}</span>
              </h2>
              {g.issues.map((i) => (
                <a
                  key={i.id}
                  data-issue={i.id}
                  href={issueUrl(i.number)}
                  onFocus={() => setCursor(ordered.indexOf(i))}
                  className={`issue-row ${i === selected ? "selected" : ""}`}
                  onMouseMove={() => i !== selected && setCursor(ordered.indexOf(i))}
                >
                  <IssueSummary client={client} issue={i} />
                </a>
              ))}
            </section>
          ))}
        </div>
      ) : (
        <Board client={client} issues={shown} />
      )}
    </main>
  );
}

function IssueSummary({ client, issue }: { client: KaishaClient; issue: Issue }) {
  const assignee = useSelector(client, (s) => s.users[issue.assigneeId ?? ""]?.name);
  const mentions = useSelector(client, (s) => s.unread[issue.channelId]?.mentions ?? 0);
  return (
    <>
      <span className={`priority ${issue.priority}`} title={PRIORITY_LABEL[issue.priority]} />
      <span className="muted issue-key">{key(issue)}</span>
      <span className="issue-title">{issue.title}</span>
      {mentions > 0 && <span className="badge">{mentions}</span>}
      {issue.labels.map((l) => (
        <span key={l} className="chip">
          {l}
        </span>
      ))}
      {assignee && <span className="muted assignee">{assignee}</span>}
    </>
  );
}

const StatusDot = ({ status }: { status: IssueStatus }) => <span className={`status ${status}`} />;

function Board({ client, issues }: { client: KaishaClient; issues: readonly Issue[] }) {
  const [over, setOver] = useState<IssueStatus | null>(null);
  return (
    <div className="board">
      {IssueStatus.options.map((status) => {
        const column = issues.filter((i) => i.status === status);
        return (
          <section
            key={status}
            aria-label={STATUS_LABEL[status]}
            className={over === status ? "over" : ""}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(status);
            }}
            onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(null)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              const issue = issues.find((i) => i.id === e.dataTransfer.getData("text/kaisha-issue"));
              if (issue && issue.status !== status) client.updateIssue(issue.id, { status });
            }}
          >
            <h2 className="group">
              <StatusDot status={status} /> {STATUS_LABEL[status]} <span className="muted">{column.length}</span>
            </h2>
            {column.map((i) => (
              <a
                key={i.id}
                href={issueUrl(i.number)}
                className="card"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/kaisha-issue", i.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
              >
                <IssueSummary client={client} issue={i} />
              </a>
            ))}
          </section>
        );
      })}
    </div>
  );
}

// --- One issue ---

export function IssuePage({ client, number }: { client: KaishaClient; number: number }) {
  const issue = useSelector(client, (s) => selectIssue(s, number));
  const creator = useSelector(client, (s) => s.users[issue?.creatorId ?? ""]?.name);
  if (!issue) {
    return (
      <main className="pane">
        <div className="muted empty">
          {ISSUE_PREFIX}-{number} doesn't exist. <a href={ISSUES_URL}>All issues</a>
        </div>
      </main>
    );
  }
  const update = (patch: IssuePatch) => client.updateIssue(issue.id, patch);
  return (
    <main className="pane issue">
      <header className="pane-header">
        <a className="back always" href={ISSUES_URL} aria-label="All issues">
          ‹
        </a>
        {key(issue)}
      </header>
      <div className="issue-body">
        <Editable key={`t${issue.id}`} client={client} label="Title" className="title" value={issue.title} onSave={(title) => update({ title })}>
          <h1>{issue.title}</h1>
        </Editable>
        <Description key={`d${issue.id}`} client={client} value={issue.description} onSave={(description) => update({ description })} />
        <IssueFields client={client} value={issue} onChange={update} />
        <p className="muted small">
          Opened by {creator} on {new Date(issue.createdAt).toLocaleDateString()}
          {issue.source && (
            <>
              {" "}
              from <a href={channelUrl(issue.source.channelId, issue.source.messageId)}>this message</a>
            </>
          )}
        </p>
        <IssueCode client={client} number={issue.number} />
        <MentionedIn client={client} of={key(issue)} />
      </div>
      <Timeline key={issue.channelId} client={client} channelId={issue.channelId} empty="No comments yet." />
      <Composer key={`composer:${issue.channelId}`} client={client} channelId={issue.channelId} placeholder="Add a comment" />
    </main>
  );
}

/** Turns something shown into a field when it's clicked, but not when that was for a link, a checkbox or selecting text. */
const editOnClick = (label: string, edit: () => void) => ({
  role: "button",
  tabIndex: 0,
  "aria-label": `Edit ${label.toLowerCase()}`,
  onClick: (e: MouseEvent) => {
    if (!(e.target as HTMLElement).closest("a, input") && (getSelection()?.isCollapsed ?? true)) edit();
  },
  onKeyDown: (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.target !== e.currentTarget) return;
    e.preventDefault();
    edit();
  },
});

/** A line of plain text. Saves on Enter or when leaving it; Escape cancels. */
export function Editable(props: {
  client: KaishaClient;
  label: string;
  value: string;
  className?: string;
  onSave: (value: string) => void;
  children: ReactNode;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <div className={`editable ${props.className ?? ""}`} {...editOnClick(props.label, () => setDraft(props.value))}>
        {props.children}
      </div>
    );
  }
  const save = () => {
    const value = draft.trim();
    if (value && value !== props.value) props.onSave(value);
    setDraft(null);
  };
  return (
    <MentionArea
      client={props.client}
      suggest={false} // nothing can be linked there
      list="below"
      autoFocus
      onFocus={(e) => e.target.value === "Untitled" && e.target.select()}
      aria-label={props.label}
      className={`editing ${props.className ?? ""}`}
      rows={1}
      value={draft}
      onText={setDraft}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Escape") setDraft(null);
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          save();
        }
      }}
    />
  );
}

/** Markdown that's written where it's read. Saves with Ctrl or ⌘ and Enter, or when leaving it; Escape cancels. */
function Description({ client, value, onSave }: { client: KaishaClient; value: string; onSave: (value: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <div className="editable" {...editOnClick("Description", () => setDraft(toTyped(client.getState(), value)))}>
        {value ? <Markdown client={client} text={value} onText={onSave} /> : <p className="muted">Add a description…</p>}
      </div>
    );
  }
  const save = () => {
    const text = toStored(client.getState(), draft).trim();
    if (text !== value) onSave(text);
    setDraft(null);
  };
  return (
    <LazyEditor
      client={client}
      label="Description"
      className="field in-place"
      autoFocus
      value={draft}
      onText={setDraft}
      onDone={save}
      onLeave={save}
      onCancel={() => setDraft(null)}
    />
  );
}

type Fields = Pick<Issue, "status" | "priority" | "assigneeId" | "labels">;

function IssueFields({
  client,
  value,
  onChange,
}: {
  client: KaishaClient;
  value: Fields;
  onChange: (patch: Partial<Fields>) => void;
}) {
  // Someone removed since can still be on it.
  const team = useSelector(client, (s) => {
    const assigned = s.users[value.assigneeId ?? ""];
    return assigned?.removed ? [...selectTeam(s), assigned] : selectTeam(s);
  });
  const [labels, setLabels] = useState<string | null>(null);
  return (
    <div className="fields">
      <select
        aria-label="Status"
        value={value.status}
        onChange={(e) => onChange({ status: IssueStatus.parse(e.target.value) })}
      >
        {IssueStatus.options.map((s) => (
          <option key={s} value={s}>
            {STATUS_LABEL[s]}
          </option>
        ))}
      </select>
      <select
        aria-label="Priority"
        value={value.priority}
        onChange={(e) => onChange({ priority: IssuePriority.parse(e.target.value) })}
      >
        {IssuePriority.options.map((p) => (
          <option key={p} value={p}>
            {PRIORITY_LABEL[p]}
          </option>
        ))}
      </select>
      <select
        aria-label="Assignee"
        value={value.assigneeId ?? ""}
        onChange={(e) => onChange({ assigneeId: e.target.value || null })}
      >
        <option value="">Unassigned</option>
        {team.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name}
          </option>
        ))}
      </select>
      <input
        aria-label="Labels, separated by commas"
        placeholder="Labels, separated by commas"
        value={labels ?? value.labels.join(", ")}
        onChange={(e) => setLabels(e.target.value)}
        onBlur={() => {
          if (labels === null) return;
          const next = [...new Set(labels.split(",").map((l) => l.trim().toLowerCase()).filter(Boolean))];
          if (next.join() !== value.labels.join()) onChange({ labels: next });
          setLabels(null);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          e.currentTarget.blur();
        }}
      />
    </div>
  );
}

// --- New issue ---

export function NewIssueDialog({
  client,
  initial,
  onClose,
}: {
  client: KaishaClient;
  initial: Partial<NewIssue>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(initial.title ?? "");
  const [description, setDescription] = useState(() => toTyped(client.getState(), initial.description ?? ""));
  const [fields, setFields] = useState<Fields>({ status: "todo", priority: "none", assigneeId: null, labels: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => ref.current?.showModal(), []);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !title.trim()) return;
    setBusy(true);
    try {
      const issue = await client.createIssue({ ...fields, title, description: toStored(client.getState(), description), source: initial.source ?? null });
      onClose();
      location.hash = issueUrl(issue.number);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <dialog ref={ref} aria-label="New issue" onClose={onClose}>
      <form
        className="stack"
        onSubmit={submit}
        onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && void submit()}
      >
        <input autoFocus aria-label="Title" placeholder="Issue title" value={title} onChange={(e) => setTitle(e.target.value)} />
        <LazyEditor
          client={client}
          label="Description"
          placeholder="Description"
          className="field"
          value={description}
          onText={setDescription}
          onDone={() => {}} // the form gets the key too, and creates the issue
        />
        <IssueFields client={client} value={fields} onChange={(patch) => setFields({ ...fields, ...patch })} />
        {error && <p className="error">{error}</p>}
        <div className="row end">
          <button type="button" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !title.trim()}>
            Create issue
          </button>
        </div>
      </form>
    </dialog>
  );
}
