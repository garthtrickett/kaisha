import { channelTitle, type KaishaClient, type State } from "@kaisha/client";
import { ISSUE_PREFIX, wordsOf, type NamedIn } from "@kaisha/protocol";
import { useEffect, useState } from "react";
import { when } from "./format";
import { readable } from "./mentions";
import { channelUrl, issueUrl, resourceUrl, supportUrl } from "./route";

function describe(s: State, m: NamedIn): { key: string; where: string; authorId: string; text: string; url: string; at: number } {
  if (m.kind === "issue") {
    const { id, number, title, creatorId, createdAt } = m.issue;
    return { key: id, where: `${ISSUE_PREFIX}-${number}`, authorId: creatorId, text: title, url: issueUrl(number), at: createdAt };
  }
  if (m.kind === "resource") {
    const { id, title, editorId, updatedAt } = m.resource;
    return { key: id, where: "resources", authorId: editorId, text: title, url: resourceUrl(id), at: updatedAt };
  }
  if (m.kind === "note") {
    const { id, conversationId, authorId, body, createdAt } = m.note;
    const where = `note on ${s.conversations[conversationId]?.subject ?? "a request"}`;
    return { key: id, where, authorId, text: readable(s, body), url: supportUrl(conversationId), at: createdAt };
  }
  const { id, channelId, authorId, createdAt } = m.message;
  const issue = Object.values(s.issues).find((i) => i.channelId === channelId);
  const channel = s.channels[channelId];
  return {
    key: id,
    where: issue ? `${ISSUE_PREFIX}-${issue.number}` : channel ? channelTitle(s, channel) : "",
    authorId,
    text: readable(s, wordsOf(m.message)),
    url: issue ? issueUrl(issue.number, id) : channelUrl(channelId, id),
    at: createdAt,
  };
}

/** Where an issue, a customer or a resource was named, as of when this was opened. Shows `none`, or nothing, if it wasn't. */
export function MentionedIn({ client, of, none }: { client: KaishaClient; of: string; none?: string }) {
  const [mentions, setMentions] = useState<readonly NamedIn[] | null>(null);
  useEffect(() => {
    let current = true;
    setMentions(null);
    client.mentionsOf(of).then(
      (found) => current && setMentions(found),
      (err: Error) => current && client.notify(err.message),
    );
    return () => void (current = false);
  }, [client, of]);
  if (!mentions) return null;
  if (!mentions.length) return none ? <p className="muted small">{none}</p> : null;
  const state = client.getState();
  return (
    <details className="mentioned" open={none !== undefined || mentions.length <= 3}>
      <summary className="muted small">
        Mentioned in {mentions.length} {mentions.length === 1 ? "place" : "places"}
      </summary>
      <ul>
        {mentions.map((m) => {
          const { key, where, authorId, text, url, at } = describe(state, m);
          return (
            <li key={key}>
              <a href={url}>{text}</a>
              <span className="muted small">
                {state.users[authorId]?.name ?? "Unknown"}, {where}, {when(at)}
              </span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
