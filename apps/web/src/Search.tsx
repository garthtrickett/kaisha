import { channelTitle, contactTitle, selectChannels, selectConversations, selectIssues, selectResources, selectTeam, type KaishaClient } from "@kaisha/client";
import { ISSUE_PREFIX, wordsOf, type Message, type SearchResponse } from "@kaisha/protocol";
import { useEffect, useRef, useState } from "react";
import { readable } from "./mentions";
import { companyUrl, channelUrl, issueUrl, mailUrl, resourceUrl, supportUrl } from "./route";
import { useSelector } from "./useSelector";

type Result = { key: string; label: string; detail: string; go: () => void };

const NOTHING: SearchResponse = { messages: [], mail: [] };

/** Jump to any channel, person, customer, issue, resource, message or email. */
export function SearchDialog({ client, onClose }: { client: KaishaClient; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState(NOTHING);
  const [picked, setPicked] = useState(0);
  const channels = useSelector(client, selectChannels);
  const issues = useSelector(client, selectIssues);
  const resources = useSelector(client, selectResources);
  const users = useSelector(client, (s) => s.users);
  const team = useSelector(client, selectTeam);
  const contacts = useSelector(client, (s) => s.contacts);
  const conversations = useSelector(client, selectConversations);

  useEffect(() => dialog.current?.showModal(), []);

  // Everything else is already on this device; only message and email text needs the server.
  useEffect(() => {
    if (query.trim().length < 2) return setFound(NOTHING);
    let current = true;
    const timer = setTimeout(() => {
      client.search(query).then(
        (results) => current && setFound(results),
        () => current && setFound(NOTHING),
      );
    }, 120);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [client, query]);

  const q = query.trim().toLowerCase();
  const has = (text: string) => text.toLowerCase().includes(q);
  const goto = (hash: string) => () => void (location.hash = hash);

  const placeOf = (m: Message): { where: string; url: string } => {
    const state = client.getState();
    const issue = Object.values(state.issues).find((i) => i.channelId === m.channelId);
    if (issue) return { where: `${ISSUE_PREFIX}-${issue.number}`, url: issueUrl(issue.number, m.id) };
    const channel = state.channels[m.channelId];
    return { where: channel ? channelTitle(state, channel) : "", url: channelUrl(m.channelId, m.id) };
  };

  const results: Result[] = [
    ...channels.filter((c) => has(c.name)).slice(0, 5).map((c) => ({ key: c.id, label: `#${c.name}`, detail: "Channel", go: goto(channelUrl(c.id)) })),
    ...team.filter((u) => has(u.name)).slice(0, 5).map((u) => ({
      key: u.id,
      label: u.name,
      detail: u.agentOf ? "Message agent" : "Message",
      go: () =>
        void client.openDm(u.id).then(
          (c) => (location.hash = channelUrl(c.id)),
          (err: Error) => client.notify(err.message),
        ),
    })),
    ...(q ? issues.filter((i) => has(`${ISSUE_PREFIX}-${i.number} ${i.title}`)).slice(0, 8) : []).map((i) => ({
      key: i.id,
      label: i.title,
      detail: `${ISSUE_PREFIX}-${i.number}`,
      go: goto(issueUrl(i.number)),
    })),
    ...(q ? resources.filter((r) => has(`${r.title}\n${readable(client.getState(), r.body)}`)).sort((a, b) => Number(has(b.title)) - Number(has(a.title))).slice(0, 5) : []).map((r) => ({
      key: r.id,
      label: r.title,
      detail: "Resource",
      go: goto(resourceUrl(r.id)),
    })),
    ...(q ? Object.values(contacts).filter((c) => has(`${contactTitle(client.getState(), c.id)} ${c.email}`)).slice(0, 5) : []).map((c) => ({
      key: c.id,
      label: contactTitle(client.getState(), c.id),
      detail: "Customer",
      go: goto(companyUrl(c.companyId)),
    })),
    ...(q ? conversations.filter((c) => has(`${c.subject} ${contactTitle(client.getState(), c.contactId)}`)).slice(0, 5) : []).map((c) => ({
      key: c.id,
      label: c.subject,
      detail: `${contactTitle(client.getState(), c.contactId)}, support`,
      go: goto(supportUrl(c.id)),
    })),
    ...found.messages.map((m) => {
      const { where, url } = placeOf(m);
      return { key: m.id, label: readable(client.getState(), wordsOf(m)), detail: `${users[m.authorId]?.name ?? "Unknown"}, ${where}`, go: goto(url) };
    }),
    ...found.mail.map((t) => ({ key: `mail:${t.id}`, label: t.subject || t.preview, detail: `${t.from}, email`, go: goto(mailUrl(t.id)) })),
  ];
  const active = Math.min(picked, results.length - 1);

  const choose = (r: Result | undefined) => {
    if (!r) return;
    dialog.current?.close();
    r.go();
  };

  return (
    <dialog ref={dialog} className="search" aria-label="Search" onClose={onClose} onClick={(e) => e.target === dialog.current && dialog.current.close()}>
      <input
        autoFocus
        aria-label="Search"
        placeholder="Search messages, email, issues, people and customers"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setPicked(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
          if (step) {
            e.preventDefault();
            setPicked(Math.max(0, Math.min(active + step, results.length - 1)));
          }
          if (e.key === "Enter") {
            e.preventDefault();
            choose(results[active]);
          }
        }}
      />
      <ul role="listbox" aria-label="Results">
        {results.map((r, i) => (
          <li
            key={r.key}
            role="option"
            aria-selected={i === active}
            ref={i === active ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
            onMouseMove={() => i !== active && setPicked(i)}
            onClick={() => choose(r)}
          >
            <span className="label">{r.label}</span>
            <span className="muted">{r.detail}</span>
          </li>
        ))}
        {q.length > 1 && results.length === 0 && <li className="muted">Nothing found.</li>}
      </ul>
    </dialog>
  );
}
