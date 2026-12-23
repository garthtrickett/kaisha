import { selectCode, selectNotLive, selectOpenBranches, selectRepos, type KaishaClient } from "@kaisha/client";
import { ISSUE_PREFIX, type CodeChange, type CodeRepo, type GitHubStatus } from "@kaisha/protocol";
import { Children, useEffect, useState, type ReactNode } from "react";
import { when } from "./format";
import { issueUrl } from "./route";
import { useSelector } from "./useSelector";

const STATE: Record<CodeChange["state"], string> = { open: "In progress", landed: "Landed", deleted: "Deleted" };
const CHECKS: Record<CodeChange["checks"], string | null> = { none: null, running: "Tests running", passed: "Tests passed", failed: "Tests failed" };

const DAY_MS = 24 * 60 * 60_000;

/** Branches should land within a day. The longer they're open, the harder it gets. */
function overdue(change: CodeChange): string | null {
  const days = Math.floor((Date.now() - change.since) / DAY_MS);
  return change.state === "open" && days > 0 ? `Open ${days} ${days === 1 ? "day" : "days"}` : null;
}

function Checks({ checks }: { checks: CodeChange["checks"] }) {
  return CHECKS[checks] && <span className={checks === "failed" ? "error" : undefined}>{CHECKS[checks]}</span>;
}

function Dotted({ children }: { children: ReactNode[] }) {
  return Children.toArray(children).flatMap((c, n) => (n ? [" · ", c] : [c]));
}

function ChangeRow({ client, change, children }: { client: KaishaClient; change: CodeChange; children?: ReactNode }) {
  const late = overdue(change);
  const saysLive = useSelector(client, (s) => s.repos[change.repo]?.live != null);
  const state = change.state !== "landed" || !saysLive ? STATE[change.state] : change.isLive ? "Live" : "Landed, not live yet";
  return (
    <li>
      <a href={change.url} target="_blank" rel="noreferrer">
        {change.branch}
      </a>{" "}
      {change.title} {children}
      <div className="muted small">
        <Dotted>
          {state}
          {late && <span className="error">{late}</span>}
          {CHECKS[change.checks] && <Checks checks={change.checks} />}
          {change.by}
          {when(change.at)}
        </Dotted>
      </div>
      {change.state === "open" && <Land client={client} change={change} />}
    </li>
  );
}

/** Branches and commits for an issue. */
export function IssueCode({ client, number }: { client: KaishaClient; number: number }) {
  const code = useSelector(client, (s) => selectCode(s, number));
  if (!code.length) return null;
  return (
    <ul className="code-changes" aria-label="Code">
      {code.map((c) => (
        <ChangeRow key={c.id} client={client} change={c}>
          <span className="muted">in {c.repo}</span>
        </ChangeRow>
      ))}
    </ul>
  );
}

/** Everything being worked on, by repository. */
export function CodePage({ client }: { client: KaishaClient }) {
  const repos = useSelector(client, selectRepos);
  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        Code
      </header>
      <div className="scroll code-page">
        {repos.map((r) => (
          <RepoSection key={r.name} client={client} repo={r} />
        ))}
        {!repos.length && <p className="muted">Push a branch named after an issue, like kai-7, and its repository shows up here.</p>}
      </div>
    </main>
  );
}

const IssueLinks = ({ change }: { change: CodeChange }) =>
  change.issues.map((n) => (
    <a key={n} href={issueUrl(n)}>
      {ISSUE_PREFIX}-{n}{" "}
    </a>
  ));

function RepoSection({ client, repo }: { client: KaishaClient; repo: CodeRepo }) {
  const open = useSelector(client, (s) => selectOpenBranches(s, repo.name));
  const notLive = useSelector(client, (s) => selectNotLive(s, repo.name));
  return (
    <section>
      <h2>{repo.name}</h2>
      <div className="muted small">
        <Dotted>
          <a href={`https://github.com/${repo.name}/commits/${repo.branch}`} target="_blank" rel="noreferrer">
            {repo.branch}
          </a>
          {CHECKS[repo.checks] && <Checks checks={repo.checks} />}
          {repo.title}
          {repo.by}
          {when(repo.at)}
        </Dotted>
      </div>
      {open.length ? (
        <ul className="code-changes">
          {open.map((c) => (
            <ChangeRow key={c.id} client={client} change={c}>
              <IssueLinks change={c} />
            </ChangeRow>
          ))}
        </ul>
      ) : (
        <p className="muted">No open branches.</p>
      )}
      {repo.live && (
        <>
          <h3>{notLive.length ? "Landed, not live yet" : "Everything that landed is live"}</h3>
          <div className="muted small">
            <Dotted>
              {`Live since ${when(repo.live.at)}`}
              {repo.live.sha !== repo.sha && (
                <a href={`https://github.com/${repo.name}/compare/${repo.live.sha}...${repo.branch}`} target="_blank" rel="noreferrer">
                  See what's waiting
                </a>
              )}
            </Dotted>
          </div>
          <ul className="code-changes">
            {notLive.map((c) => (
              <ChangeRow key={c.id} client={client} change={c}>
                <IssueLinks change={c} />
              </ChangeRow>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Land({ client, change }: { client: KaishaClient; change: CodeChange }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = change.landing !== null;
  const set = (landing: boolean) => {
    setBusy(true);
    setError(null);
    client
      .land(change.id, landing)
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  };
  return (
    <div className="row">
      {busy ? (
        <span className="muted small">{waiting ? "One moment…" : "Landing…"}</span>
      ) : waiting ? (
        <>
          <span className="muted small">Lands once its tests pass</span>
          <button onClick={() => set(false)}>Cancel</button>
        </>
      ) : (
        <button onClick={() => set(true)}>Land</button>
      )}
      {error && <span className="error small">{error}</span>}
    </div>
  );
}

/** GitHub takes a form, not a request, so that the person sees and agrees to what they're making. */
function post(action: string, manifest: string): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}

export function GitHubSettings({ client }: { client: KaishaClient }) {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (err: Error) => setError(err.message);
  useEffect(() => {
    client.github().then(setStatus, fail);
  }, [client]);
  return (
    <div className="stack">
      <span>GitHub shows branches and test results on the issues they're for. Name a branch like kai-7 to link it.</span>
      {status && !status.app && (
        <>
          <button className="primary" onClick={() => client.connectGitHub().then((s) => post(s.action, s.manifest), fail)}>
            Connect GitHub
          </button>
          <p className="muted small">GitHub asks you to create an app, then which repositories it may use.</p>
        </>
      )}
      {status?.app && (
        <>
          {status.repos.length > 0 && (
            <details>
              <summary>{status.repos.length === 1 ? "1 repository" : `${status.repos.length} repositories`}</summary>
              {status.repos.map((r) => (
                <div key={r.name}>
                  {r.name} {r.private && <span className="muted small">Private</span>}
                </div>
              ))}
            </details>
          )}
          <a href={status.app.installUrl} target="_blank" rel="noreferrer">
            {status.repos.length ? "Change repositories" : "Choose repositories"}
          </a>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
