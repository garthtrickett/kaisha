import type { KaishaClient } from "@kaisha/client";
import type { Agent, AgentAccess } from "@kaisha/protocol";
import { useEffect, useState, type FormEvent } from "react";
import { when } from "./format";

type NewKey = { name: string; key: string };

/** How to connect an agent, by what it runs in. */
const SETUPS = {
  claude: {
    label: "Claude Code",
    how: "Run this once on each machine:",
    text: ({ key }: NewKey) =>
      `claude mcp add --scope user --transport http kaisha ${location.origin}/mcp --header "Authorization: Bearer ${key}"`,
  },
  codex: {
    label: "Codex",
    how: "Add this to ~/.codex/config.toml on each machine:",
    text: ({ key }: NewKey) => `[mcp_servers.kaisha]\nurl = "${location.origin}/mcp"\nhttp_headers = { Authorization = "Bearer ${key}" }`,
  },
  other: {
    label: "Something else",
    how: "Give it this:",
    text: ({ name, key }: NewKey) =>
      `You're "${name}" in Kaisha, our team's app. Read ${location.origin}/api/docs to see how it works. Your key is ${key}. Keep it secret.`,
  },
};
type Setup = keyof typeof SETUPS;

/** The user's agents: teammates with their own name, which they decide the access of. */
export function Agents({ client }: { client: KaishaClient }) {
  const [agents, setAgents] = useState<readonly Agent[]>([]);
  const [name, setName] = useState("");
  const [access, setAccess] = useState<AgentAccess>({ support: "none", email: false });
  const [made, setMade] = useState<NewKey | null>(null);
  const [setup, setSetup] = useState<Setup>("claude");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fail = (err: Error) => setError(err.message);
  useEffect(() => {
    client.agents().then(setAgents, fail);
  }, [client]);

  const replace = (agent: Agent) => setAgents((all) => all.map((a) => (a.user.id === agent.user.id ? agent : a)));
  const show = ({ agent, key }: { agent: Agent; key: string }) => {
    setMade({ name: agent.user.name, key });
    setCopied(false);
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    client.createAgent(name.trim(), access).then((result) => {
      setAgents((all) => [...all, result.agent]);
      show(result);
      setName("");
      setAccess({ support: "none", email: false });
    }, fail);
  };
  const newKey = (a: Agent) => {
    if (!confirm(`Make a new key for ${a.user.name}? The old one stops working.`)) return;
    client.replaceAgentKey(a.user.id).then(show, fail);
  };
  const remove = (a: Agent) => {
    if (!confirm(`Remove ${a.user.name}? It loses access at once. What it wrote stays.`)) return;
    client.removeAgent(a.user.id).then(() => setAgents((all) => all.filter((x) => x.user.id !== a.user.id)), fail);
  };

  return (
    <div className="stack">
      <span>
        Agents join the team under their own name. You can message, @mention and assign them.{" "}
        <a href="/api/docs" target="_blank">
          What they can do
        </a>
      </span>
      {agents.map((a) => (
        <div key={a.user.id} className="agent">
          <div className="row">
            <span className="grow">
              {a.user.name} <span className="muted small">{a.lastUsedAt ? `Active ${when(a.lastUsedAt)}` : "Not connected yet"}</span>
            </span>
            <button onClick={() => newKey(a)}>New key</button>
            <button onClick={() => remove(a)}>Remove</button>
          </div>
          <AccessChoice value={a.access} onChange={(to) => client.setAgentAccess(a.user.id, to).then(replace, fail)} />
        </div>
      ))}
      {made && (
        <div className="stack">
          <label className="stack">
            Connect {made.name}. The key won't be shown again.
            <select
              value={setup}
              onChange={(e) => {
                setSetup(e.target.value as Setup);
                setCopied(false);
              }}
            >
              {Object.entries(SETUPS).map(([id, { label }]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="stack">
            {SETUPS[setup].how}
            <textarea readOnly rows={5} value={SETUPS[setup].text(made)} onFocus={(e) => e.target.select()} />
          </label>
          <button
            type="button"
            onClick={() => navigator.clipboard.writeText(SETUPS[setup].text(made)).then(() => setCopied(true), () => setError("Couldn't copy. Select the text instead."))}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      )}
      <form className="agent" onSubmit={create}>
        <div className="row">
          <input aria-label="New agent's name" placeholder="New agent's name" value={name} onChange={(e) => setName(e.target.value)} />
          <button disabled={!name.trim()}>Add agent</button>
        </div>
        {name.trim() && <AccessChoice value={access} onChange={setAccess} />}
      </form>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function AccessChoice({ value, onChange }: { value: AgentAccess; onChange: (to: AgentAccess) => void }) {
  return (
    <>
      <p className="muted small">Can use chat and issues, and:</p>
      <select
        aria-label="Customers"
        value={value.support}
        onChange={(e) => onChange({ ...value, support: e.target.value as AgentAccess["support"] })}
      >
        <option value="none">No access to customers</option>
        <option value="draft">Draft replies to customers, for you to send</option>
        <option value="answer">Answer customers directly</option>
      </select>
      <label className="row small">
        <input type="checkbox" checked={value.email} onChange={(e) => onChange({ ...value, email: e.target.checked })} />
        Read and send your email
      </label>
    </>
  );
}
