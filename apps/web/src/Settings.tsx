import type { KaishaClient } from "@kaisha/client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Agents } from "./Agents";
import { APK_URL, installedVersion } from "./android";
import { GitHubSettings } from "./Code";
import { pushState, turnOffPush, turnOnPush, type PushState } from "./push";
import { useSelector } from "./useSelector";

export function SettingsDialog({ client, onClose }: { client: KaishaClient; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const current = useSelector(client, (s) => s.me?.name ?? "");
  const [name, setName] = useState(current);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => dialog.current?.showModal(), []);

  const rename = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    client.rename(name).then(
      () => setSaved(true),
      (err: Error) => setError(err.message),
    );
  };

  const signOut = async () => {
    await turnOffPush(client).catch(() => {}); // don't leave this person's messages popping up here
    await client.logout();
    location.hash = "";
  };

  return (
    <dialog ref={dialog} aria-label="Settings" onClose={onClose}>
      <h2>Settings</h2>
      <form className="stack" onSubmit={rename}>
        <label htmlFor="name">Your name, which people use to @mention you</label>
        <div className="row">
          <input
            id="name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setSaved(false);
            }}
          />
          <button disabled={!name.trim() || name === current}>{saved ? "Saved" : "Save"}</button>
        </div>
        {error && <p className="error">{error}</p>}
      </form>
      <Notifications client={client} />
      <AndroidApp />
      <Agents client={client} />
      <GitHubSettings client={client} />
      <div className="row between">
        <button onClick={() => void signOut()}>Sign out</button>
        <button onClick={() => dialog.current?.close()}>Close</button>
      </div>
    </dialog>
  );
}

function AndroidApp() {
  if (!/Android/.test(navigator.userAgent)) return null;
  const installed = installedVersion();
  return (
    <div className="stack">
      {installed ? (
        <span className="muted">Android app, version {installed}</span>
      ) : (
        <span>
          Kaisha is also an Android app. <a href={APK_URL}>Download it</a>, then open the file to install it.
        </span>
      )}
    </div>
  );
}

function Notifications({ client }: { client: KaishaClient }) {
  const [state, setState] = useState<PushState | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    pushState().then(setState, () => setState("unsupported"));
  }, []);
  const run = (action: (c: KaishaClient) => Promise<PushState>) => {
    setError(null);
    action(client).then(setState, (err: Error) => setError(err.message));
  };
  return (
    <div className="stack">
      <span>Notifications for direct messages, mentions, threads and your issues</span>
      {state === "on" && <button onClick={() => run(turnOffPush)}>Turn off on this device</button>}
      {state === "off" && (
        <button className="primary" onClick={() => run(turnOnPush)}>
          Turn on for this device
        </button>
      )}
      {state === "blocked" && <p className="muted">Blocked. Allow notifications for this site in your browser settings.</p>}
      {state === "unsupported" && (
        <p className="muted">
          Not available here. On an iPhone or iPad, add Kaisha to your Home Screen from the Share menu and open it from
          there.
        </p>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
