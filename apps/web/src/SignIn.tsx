import type { KaishaClient } from "@kaisha/client";
import { useEffect, useState, type FormEvent } from "react";

export const signInToken = (hash: string): string | null => /^#\/signin\/(.+)$/.exec(hash)?.[1] ?? null;

export function SignIn({ client }: { client: KaishaClient }) {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [devLogin, setDevLogin] = useState(false);

  useEffect(() => {
    client.authConfig().then((c) => setDevLogin(c.devLogin), () => {});
  }, [client]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await client.requestLink(email);
      setSentTo(email.trim());
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (sentTo) {
    return (
      <div className="center">
        <div className="login">
          <h1>Check your email</h1>
          <p className="muted">
            If {sentTo} is on the team, a sign-in link is on its way. It works once and expires in 15 minutes.
          </p>
          <button className="link" onClick={() => setSentTo(null)}>
            Use a different address
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="center">
      <div className="login">
        <h1>Kaisha</h1>
        <form className="stack" onSubmit={submit}>
          <input
            type="email"
            autoFocus
            autoComplete="email"
            aria-label="Email"
            placeholder="you@company.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <button className="primary" disabled={!email.trim()}>
            Email me a sign-in link
          </button>
        </form>
        {error && <p className="error">{error}</p>}
        {devLogin && <DevLogin client={client} />}
      </div>
    </div>
  );
}

function DevLogin({ client }: { client: KaishaClient }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    client.devLogin(name).catch((err: Error) => setError(err.message));
  };
  return (
    <form className="stack dev" onSubmit={submit}>
      <p className="muted">Development sign-in: pick any name.</p>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" />
      <button disabled={!name.trim()}>Sign in</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/** Opened from the email. A click is required because mail scanners pre-open links. */
export function ConfirmSignIn({ client, token }: { client: KaishaClient; token: string }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    try {
      await client.verifyLink(token);
      location.hash = "";
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="center">
      <div className="login">
        <h1>Kaisha</h1>
        {error ? (
          <>
            <p className="error">{error}</p>
            <a href="#">Back to sign-in</a>
          </>
        ) : (
          <button className="primary" autoFocus disabled={busy} onClick={() => void confirm()}>
            Continue to Kaisha
          </button>
        )}
      </div>
    </div>
  );
}
