import { selectCode, type KaishaClient } from "@kaisha/client";
import type { CodeChange, GitHubStatus } from "@kaisha/protocol";
import { useEffect, useState } from "react";
import { when } from "./format";
import { useSelector } from "./useSelector";

const STATE: Record<CodeChange["state"], string> = { open: "In progress", landed: "Landed", deleted: "Deleted" };
const CHECKS: Record<CodeChange["checks"], string | null> = { none: null, running: "Tests running", passed: "Tests passed", failed: "Tests failed" };

/** Branches and commits for an issue. */
export function IssueCode({ client, number }: { client: KaishaClient; number: number }) {
  const code = useSelector(client, (s) => selectCode(s, number));
  if (!code.length) return null;
  return (
    <ul className="code-changes" aria-label="Code">
      {code.map((c) => (
        <li key={c.id}>
          <a href={c.url} target="_blank" rel="noreferrer">
            {c.branch}
          </a>{" "}
          {c.title}
          <div className="muted small">
            {STATE[c.state]}
            {CHECKS[c.checks] && (
              <>
                {" · "}
                <span className={c.checks === "failed" ? "error" : undefined}>{CHECKS[c.checks]}</span>
              </>
            )}
            {` · ${c.repo} · ${c.by} · ${when(c.at)}`}
          </div>
        </li>
      ))}
    </ul>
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
          {status.repos.map((r) => (
            <span key={r.name}>
              {r.name} {r.private && <span className="muted small">Private</span>}
            </span>
          ))}
          <a href={status.app.installUrl} target="_blank" rel="noreferrer">
            {status.repos.length ? "Change repositories" : "Choose repositories"}
          </a>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
