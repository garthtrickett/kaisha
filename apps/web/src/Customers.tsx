import type { KaishaClient } from "@kaisha/client";
import type { Contact } from "@kaisha/protocol";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { MentionedIn } from "./MentionedIn";
import { useSelector } from "./useSelector";

/** Companies and their people, who can ask for help on the support page. */
export function CustomersPage({ client, companyId }: { client: KaishaClient; companyId: string | null }) {
  const companies = useSelector(client, (s) => Object.values(s.companies).sort((a, b) => a.name.localeCompare(b.name)));
  const contacts = useSelector(client, (s) => Object.values(s.contacts).sort((a, b) => a.name.localeCompare(b.name)));
  /** Whose mentions are shown: the company a link led to, or one picked here. */
  const [opened, setOpened] = useState(companyId);
  useEffect(() => {
    setOpened(companyId);
    if (companyId) document.getElementById(`company-${companyId}`)?.scrollIntoView({ block: "center" });
  }, [companyId]);
  /** The company a new person is being added to; empty for a new company. */
  const [adding, setAdding] = useState<string | null>(null);
  const [editing, setEditing] = useState<Contact | null>(null);

  const rename = (id: string, before: string) => {
    const name = prompt("Company name", before)?.trim();
    if (name && name !== before) client.renameCompany(id, name).catch((err: Error) => client.notify(err.message));
  };
  return (
    <main className="pane">
      <header className="pane-header">
        <a className="back" href="#" aria-label="Back">
          ‹
        </a>
        <span className="grow">Customers</span>
        <button className="primary" onClick={() => setAdding("")}>
          New customer
        </button>
      </header>
      <div className="scroll">
        {companies.length === 0 && (
          <div className="muted empty">Add a company and someone who works there. They can then ask you for help.</div>
        )}
        {companies.map((c) => (
          <section key={c.id} id={`company-${c.id}`} className="company">
            <div className="row">
              <h2 className="grow">{c.name}</h2>
              <button aria-expanded={opened === c.id} onClick={() => setOpened(opened === c.id ? null : c.id)}>
                Mentions
              </button>
              <button onClick={() => rename(c.id, c.name)}>Rename</button>
              <button onClick={() => setAdding(c.name)}>Add person</button>
            </div>
            {contacts
              .filter((p) => p.companyId === c.id)
              .map((p) => (
                <ContactRow key={p.id} client={client} contact={p} onEdit={() => setEditing(p)} />
              ))}
            {opened === c.id && <MentionedIn client={client} of={`company:${c.id}`} none={`Nobody has mentioned ${c.name} yet. Write @ and its name to do so.`} />}
          </section>
        ))}
        <p className="muted empty small">
          Customers sign in at{" "}
          <a href="/support/" target="_blank">
            {location.host}/support
          </a>{" "}
          with their email address. They only ever see their own requests.
        </p>
      </div>
      {adding !== null && <ContactDialog client={client} company={adding} contact={null} onClose={() => setAdding(null)} />}
      {editing && <ContactDialog client={client} company="" contact={editing} onClose={() => setEditing(null)} />}
    </main>
  );
}

function ContactRow({ client, contact: p, onEdit }: { client: KaishaClient; contact: Contact; onEdit: () => void }) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const invite = async () => {
    if (!confirm(`Email ${p.name} (${p.email}) a link to the support page?`)) return;
    setState("sending");
    try {
      await client.invite(p);
      setState("sent");
    } catch (err) {
      client.notify((err as Error).message);
      setState("idle");
    }
  };
  return (
    <div className="contact">
      <div className="grow">
        <div>{p.name}</div>
        <div className="muted small">
          {p.email}
          {!p.canSignIn && ", can't sign in"}
        </div>
      </div>
      {p.canSignIn && (
        <button disabled={state !== "idle"} onClick={() => void invite()}>
          {{ idle: "Email invite", sending: "Sending…", sent: "Invite sent" }[state]}
        </button>
      )}
      <button onClick={onEdit}>Edit</button>
    </div>
  );
}

function ContactDialog({
  client,
  company: initialCompany,
  contact,
  onClose,
}: {
  client: KaishaClient;
  company: string;
  contact: Contact | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [company, setCompany] = useState(initialCompany);
  const [name, setName] = useState(contact?.name ?? "");
  const [email, setEmail] = useState(contact?.email ?? "");
  const [canSignIn, setCanSignIn] = useState(contact?.canSignIn ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => ref.current?.showModal(), []);

  const title = contact ? contact.name : initialCompany ? `Add someone at ${initialCompany}` : "New customer";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await (contact ? client.updateContact(contact.id, { name, email, canSignIn }) : client.addCustomer({ company, name, email }));
      ref.current?.close();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <dialog ref={ref} aria-label={title} onClose={onClose}>
      <h2>{title}</h2>
      <form className="stack" onSubmit={submit}>
        {!contact && !initialCompany && (
          <input autoFocus aria-label="Company" placeholder="Company" value={company} onChange={(e) => setCompany(e.target.value)} />
        )}
        <input aria-label="Name" placeholder="Their name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
        <input
          type="email"
          aria-label="Email"
          placeholder="Their email address"
          autoComplete="off"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        {contact && (
          <label className="row">
            <input type="checkbox" checked={canSignIn} onChange={(e) => setCanSignIn(e.target.checked)} />
            Can sign in and ask for help
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <div className="row end">
          <button type="button" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !name.trim() || !email.trim() || (!contact && !company.trim())}>
            {contact ? "Save" : "Add"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
