import { selectResource, selectResources, type KaishaClient } from "@kaisha/client";
import { useEffect, useState } from "react";
import { when } from "./format";
import { Editable, useShortcut } from "./Issues";
import { LazyEditor } from "./LazyEditor";
import { Markdown } from "./Markdown";
import { MentionedIn } from "./MentionedIn";
import { readable, toStored, toTyped } from "./mentions";
import { RESOURCES_URL, resourceUrl } from "./route";
import { useSelector } from "./useSelector";

/** The team's documents. */
export function ResourcesPage({ client }: { client: KaishaClient }) {
  const resources = useSelector(client, selectResources);
  const users = useSelector(client, (s) => s.users);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = resources.filter((r) => {
    const text = words.length ? `${r.title}\n${readable(client.getState(), r.body)}`.toLowerCase() : "";
    return words.every((w) => text.includes(w));
  });

  const create = () => {
    setBusy(true);
    client.createResource("Untitled").then(
      (r) => (location.hash = resourceUrl(r.id)),
      (err: Error) => {
        client.notify(err.message);
        setBusy(false);
      },
    );
  };
  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow">Resources</span>
        <button className="primary" disabled={busy} onClick={create}>
          New resource
        </button>
      </header>
      {resources.length > 0 && (
        <div className="toolbar">
          <input type="search" placeholder="Filter by title or text" aria-label="Filter resources" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
      )}
      {shown.length === 0 ? (
        <div className="muted empty">{resources.length ? "No resources match." : "Nothing here yet. Keep how-tos, plans and anything else worth finding again."}</div>
      ) : (
        <div className="scroll">
          {shown.map((r) => (
            <a key={r.id} href={resourceUrl(r.id)} className="issue-row">
              <span className="issue-title">{r.title}</span>
              <span className="muted small">
                {users[r.editorId]?.name}, {when(r.updatedAt)}
              </span>
            </a>
          ))}
        </div>
      )}
    </main>
  );
}

export function ResourcePage({ client, id }: { client: KaishaClient; id: string }) {
  const resource = useSelector(client, (s) => selectResource(s, id));
  const unsaved = useSelector(client, (s) => s.unsaved[id]);
  const editor = useSelector(client, (s) => s.users[s.resources[id]?.editorId ?? ""]?.name);
  const isOffline = useSelector(client, (s) => s.status !== "online");
  const text = useSelector(client, (s) => toTyped(s, s.unsaved[id]?.body ?? s.resources[id]?.body ?? ""));
  const [isEditing, setEditing] = useState(() => resource?.body === "");

  // Leaving is a pause too.
  useEffect(() => {
    const save = () => client.getState().unsaved[id]?.state === "typing" && client.saveNow(id);
    const onHide = () => document.visibilityState === "hidden" && save();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      save();
    };
  }, [client, id]);

  useShortcut((k) => {
    if (k !== "e" || !resource) return false;
    setEditing(!isEditing);
    return true;
  });

  if (!resource) {
    return (
      <main className="pane">
        <div className="muted empty">
          This resource doesn't exist. <a href={RESOURCES_URL}>All resources</a>
        </div>
      </main>
    );
  }

  const remove = () => {
    if (!confirm(`Delete ${resource.title} for everyone? It can't be brought back.`)) return;
    client.removeResource(id).then(
      () => (location.hash = RESOURCES_URL),
      (err: Error) => client.notify(err.message),
    );
  };
  const isBehind = unsaved !== undefined && resource.version > unsaved.basedOn;
  const status = !unsaved ? (isEditing ? "Saved" : "") : unsaved.state === "stuck" ? "Not saved" : isOffline ? "Saves when you're back online" : "Saving…";
  return (
    <main className="pane resource">
      <header className="pane-header">
        <a className="back always" href={RESOURCES_URL} aria-label="All resources">
          ‹
        </a>
        <span className="grow muted small" role="status">
          {status}
        </span>
        <button onClick={remove}>Delete</button>
        <button title={`${isEditing ? "Preview" : "Edit"} (E)`} onClick={() => setEditing(!isEditing)}>
          {isEditing ? "Preview" : "Edit"} <kbd>E</kbd>
        </button>
      </header>
      {unsaved?.state === "stuck" && (
        <div className="stuck" role="alert">
          <span className="grow">{isBehind ? `${editor ?? "Someone"} changed this while you were writing.` : unsaved.problem} What you wrote is still here.</span>
          <button onClick={() => client.saveNow(id)}>{isBehind ? "Save mine over it" : "Try again"}</button>
          <button onClick={() => confirm("Throw away what you wrote?") && client.discardUnsaved(id)}>Drop mine</button>
        </div>
      )}
      <div className="scroll">
        <article>
          <Editable key={id} client={client} label="Title" className="title" value={resource.title} onSave={(title) => client.renameResource(id, title)}>
            <h1>{resource.title}</h1>
          </Editable>
          {isEditing ? (
            <LazyEditor
              client={client}
              label="Text"
              placeholder="Write in Markdown. # makes a heading, and @ names people, issues and customers."
              autoFocus
              value={text}
              onText={(typed) => client.writeResource(id, toStored(client.getState(), typed))}
              onDone={() => setEditing(false)}
            />
          ) : resource.body.trim() ? (
            <Markdown
              client={client}
              text={resource.body}
              onText={(body) => {
                client.writeResource(id, body);
                client.saveNow(id);
              }}
            />
          ) : (
            <p className="muted">Nothing written yet.</p>
          )}
          <MentionedIn client={client} of={`resource:${id}`} />
        </article>
      </div>
    </main>
  );
}
