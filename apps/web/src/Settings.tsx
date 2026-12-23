import type { KaishaClient } from "@kaisha/client";
import type { ApiKey } from "@kaisha/protocol";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { when } from "./format";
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
      <ApiKeys client={client} />
      <div className="row between">
        <button onClick={() => void signOut()}>Sign out</button>
        <button onClick={() => dialog.current?.close()}>Close</button>
      </div>
    </dialog>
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

/** Keys that let agents and scripts use Kaisha as this person. */
function ApiKeys({ client }: { client: KaishaClient }) {
  const [keys, setKeys] = useState<readonly ApiKey[]>([]);
  const [name, setName] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (err: Error) => setError(err.message);
  useEffect(() => {
    client.apiKeys().then(setKeys, fail);
  }, [client]);

  const create = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    client.createApiKey(name).then((made) => {
      setKeys((all) => [made.key, ...all]);
      setSecret(made.secret);
      setName("");
    }, fail);
  };
  const remove = (key: ApiKey) => {
    if (!confirm(`Delete "${key.name}"? Whatever uses it stops working.`)) return;
    client.deleteApiKey(key.id).then(() => setKeys((all) => all.filter((k) => k.id !== key.id)), fail);
  };
  return (
    <div className="stack">
      <span>
        API keys for your agents and scripts. Each can do everything you can, including email.{" "}
        <a href="/api/docs" target="_blank">
          How to use them
        </a>
      </span>
      {secret && (
        <label className="stack">
          Copy this now. It won't be shown again.
          <input readOnly value={secret} onFocus={(e) => e.target.select()} />
        </label>
      )}
      {keys.map((k) => (
        <div key={k.id} className="row">
          <span className="grow">
            {k.name} <span className="muted small">{k.lastUsedAt ? `Used ${when(k.lastUsedAt)}` : "Never used"}</span>
          </span>
          <button onClick={() => remove(k)}>Delete</button>
        </div>
      ))}
      <form className="row" onSubmit={create}>
        <input aria-label="New key name" placeholder="What it's for" value={name} onChange={(e) => setName(e.target.value)} />
        <button disabled={!name.trim()}>Create key</button>
      </form>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
