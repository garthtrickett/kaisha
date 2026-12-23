/** Handles one thing that needs the agent: gather what it's about, let the model decide, then do that. */
import { setTimeout as sleep } from "node:timers/promises";
import { ISSUE_PREFIX, type Attachment, type InboxItem, type IssuePatch, type Message, type Snapshot, type SupportMessage, type TeamInboxItem } from "@kaisha/protocol";
import { ApiError, type Api } from "./api";
import { customerOf, issuesNamed, picturesIn, supportTask, teamTask, type IssueChange, type NewIssue, type Picture, type Task } from "./prompt";

export type Think = <T>(task: Task<T>) => Promise<T>;
type Deps = Readonly<{ api: Api; think: Think; knowledge: string }>;

const RECENT = 30;

/** The same on every attempt at the same activity, so a retry after a crash can't post twice. */
const clientIdFor = (item: InboxItem, what: string): string => `${item.id}:${item.at}:${what}`;

/** Agents don't answer agents: two of them could keep each other going forever. */
const isPerson = (s: Snapshot, userId: string): boolean => s.users.some((u) => u.id === userId && u.agentOf === null);

export async function handle(deps: Deps, item: InboxItem): Promise<void> {
  const s = await deps.api.snapshot();
  if ("channelId" in item) await handleTeam(deps, s, item);
  // Named in a resource: that's to know about, and there's nowhere to answer.
  else if (item.cause.kind === "support") await handleSupport(deps, s, item, item.cause.conversationId);
  await deps.api.mark(item, "done");
}

/** "nobody" is a real answer, unlike a name that isn't on the team. */
function findPerson(s: Snapshot, name: string | null): { id: string | null; name: string } | "unknown" | null {
  if (!name) return null;
  const wanted = name.replace(/^@/, "").toLowerCase();
  if (wanted === "nobody") return { id: null, name: "nobody" };
  return s.users.find((u) => !u.removed && u.name.toLowerCase() === wanted) ?? "unknown";
}

async function openIssue(api: Api, s: Snapshot, wanted: Pick<NewIssue, "title" | "description"> & Partial<NewIssue>): Promise<string> {
  const { title, description, priority, labels } = wanted;
  const person = findPerson(s, wanted.assignee ?? null);
  const assigneeId = person && person !== "unknown" ? person.id : null;
  const issue = await api.openIssue({ title, description, priority: priority ?? "none", labels: labels ?? [], assigneeId });
  const details = [
    priority && priority !== "none" && `${priority} priority`,
    assigneeId && person !== "unknown" && `for ${person?.name}`,
    person === "unknown" && `for nobody, as I don't know who ${wanted.assignee} is`,
  ].filter(Boolean);
  return `Opened ${ISSUE_PREFIX}-${issue.number}: ${issue.title}${details.length ? ` (${details.join(", ")})` : ""}`;
}

/** Makes a change and says what came of it, so what people read is what happened and not what the model meant to do. */
async function changeIssue(api: Api, s: Snapshot, change: IssueChange, clientId: string): Promise<string> {
  const key = `${ISSUE_PREFIX}-${change.number}`;
  const issue = s.issues.find((i) => i.number === change.number);
  if (!issue) return `There's no ${key}, so I changed nothing there.`;
  const { status, priority, title, description, labels, comment } = change;
  const person = findPerson(s, change.assignee);
  if (person === "unknown") return `I don't know who ${change.assignee} is, so I didn't change ${key}.`;

  const patch: IssuePatch = {
    ...(status && { status }),
    ...(priority && { priority }),
    ...(person && { assigneeId: person.id }),
    ...(title && { title }),
    ...(description !== null && { description }),
    ...(labels && { labels }),
  };
  const done = [
    status && `marked ${status.replace("_", " ")}`,
    priority && `priority set to ${priority}`,
    person && (person.id ? `assigned to ${person.name}` : "unassigned"),
    title && "title changed",
    description !== null && "description changed",
    labels && `labels set to ${labels.join(", ") || "none"}`,
    comment && "comment added",
  ].filter(Boolean);
  if (!done.length) return "";
  try {
    if (comment) await api.say(issue.channelId, comment, null, clientId);
    if (Object.keys(patch).length) await api.updateIssue(issue.id, patch);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status >= 500) throw err; // worth another try
    console.error(err.message);
    return `Kaisha didn't accept my change to ${key}.`;
  }
  return `${key}: ${done.join(", ")}`;
}

/** Where an answer to this goes: the issue, the thread, or a new thread under a mention. */
function placeOf(s: Snapshot, item: TeamInboxItem) {
  const issue = s.issues.find((i) => i.channelId === item.channelId) ?? null;
  const channel = s.channels.find((c) => c.id === item.channelId);
  const isOpenChannel = !issue && channel?.members === null;
  const mentionId = item.cause.kind === "message" ? item.cause.messageId : null;
  const parentId = item.threadId ?? (isOpenChannel ? mentionId : null);
  return { issue, parentId, name: issue ? `${ISSUE_PREFIX}-${issue.number}` : isOpenChannel ? `#${channel?.name}` : "a direct conversation" };
}

/** A voice note arrives before its transcript does. Waits for that, but not forever. */
async function writtenOut<T extends Message | SupportMessage>(load: () => Promise<readonly T[]>): Promise<readonly T[]> {
  const until = Date.now() + 5 * 60_000;
  for (;;) {
    const messages = await load();
    if (Date.now() > until || messages.every((m) => m.attachments.every((a) => a.state === "ready"))) return messages;
    await sleep(2000);
  }
}

/** Leaves out any that can't be opened: the rest is still worth answering. */
async function look(api: Api, files: readonly Attachment[]): Promise<readonly Picture[]> {
  const seen = await Promise.all(
    files.map(async ({ id }) => {
      try {
        return [{ fileId: id, data: await api.picture(id) }];
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        console.error(err.message);
        return [];
      }
    }),
  );
  return seen.flat();
}

async function handleTeam({ api, think, knowledge }: Deps, s: Snapshot, item: TeamInboxItem): Promise<void> {
  if (!isPerson(s, item.actorId)) return;
  const { issue, parentId, name } = placeOf(s, item);
  const all = await writtenOut(() => (item.threadId ? api.thread(item.channelId, item.threadId) : api.recent(item.channelId, RECENT)));
  // Up to the message this is about: a busy channel has moved on by now.
  const { cause } = item;
  const end = cause.kind === "message" ? all.findIndex((m) => m.id === cause.messageId) : -1;
  const messages = end < 0 ? all : all.slice(0, end + 1);
  const named = await Promise.all(
    issuesNamed(s, messages, issue).map(async (i) => ({ issue: i, comments: await api.recent(i.channelId, RECENT) })),
  );
  const pictures = await look(api, picturesIn([...named.flatMap((n) => n.comments), ...messages]));
  const decision = await think(teamTask(s, knowledge, { place: name, why: cause.kind, issue, messages, named, pictures }));
  const results: string[] = [];
  // Changes first: repeating them after a failure is harmless, while opening an issue again isn't.
  for (const [n, change] of decision.issueChanges.entries()) results.push(await changeIssue(api, s, change, clientIdFor(item, `c${n}`)));
  for (const wanted of decision.newIssues) results.push(await openIssue(api, s, wanted));
  const body = [decision.message, results.filter(Boolean).join("\n")].filter(Boolean).join("\n\n");
  if (body) await api.say(item.channelId, body, parentId, clientIdFor(item, "say"));
}

async function handleSupport({ api, think, knowledge }: Deps, s: Snapshot, item: InboxItem, id: string): Promise<void> {
  const conversation = s.conversations.find((c) => c.id === id);
  if (conversation?.status !== "open") return;
  const messages = await writtenOut(() => api.support(id));
  const last = messages[messages.length - 1];
  const needsUs = last?.kind === "customer" || (last?.kind === "note" && isPerson(s, last.authorId));
  if (!needsUs) return;
  const customer = customerOf(s, conversation.contactId);
  const pictures = await look(api, picturesIn(messages));
  const decision = await think(supportTask(s, knowledge, { customer, draft: conversation.draft?.body ?? null, messages, pictures }));
  const opened = decision.issue && (await openIssue(api, s, decision.issue));
  const note = [decision.message, opened].filter(Boolean).join("\n\n");
  if (note) await api.note(id, note, clientIdFor(item, "note"));
  // Last, so what people are notified about is the reply waiting for them.
  if (decision.draft) await api.draft(id, decision.draft);
}

/** After too many failures: say so where people will see it, and stop trying. */
export async function giveUp({ api }: Pick<Deps, "api">, item: InboxItem): Promise<void> {
  const clientId = clientIdFor(item, "failed");
  if ("channelId" in item) {
    const { parentId } = placeOf(await api.snapshot(), item);
    await api.say(item.channelId, "Sorry, I couldn't work on this just now. Mention me again to retry.", parentId, clientId);
  } else if (item.cause.kind === "support") {
    await api.note(item.cause.conversationId, "I couldn't draft a reply to this, so it needs one of you.", clientId);
  }
  await api.mark(item, "done");
}
