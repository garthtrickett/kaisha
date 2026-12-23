/** Handles one thing that needs the agent: gather what it's about, let the model decide, then do that. */
import { ISSUE_PREFIX, type InboxItem, type Snapshot, type TeamInboxItem } from "@kaisha/protocol";
import type { Api } from "./api";
import { customerOf, supportTask, teamTask, type Decision, type Task } from "./prompt";

export type Think = (task: Task) => Promise<Decision>;
type Deps = Readonly<{ api: Api; think: Think; knowledge: string }>;

const RECENT = 30;

/** The same on every attempt at the same activity, so a retry after a crash can't post twice. */
const clientIdFor = (item: InboxItem, what: string): string => `${item.id}:${item.at}:${what}`;

/** Agents don't answer agents: two of them could keep each other going forever. */
const isPerson = (s: Snapshot, userId: string): boolean => s.users.some((u) => u.id === userId && u.agentOf === null);

export async function handle(deps: Deps, item: InboxItem): Promise<void> {
  const s = await deps.api.snapshot();
  if ("channelId" in item) await handleTeam(deps, s, item);
  else if (item.cause.kind === "support") await handleSupport(deps, s, item, item.cause.conversationId);
  await deps.api.mark(item, "done");
}

async function openIssue(api: Api, decision: Decision): Promise<string | null> {
  if (!decision.issue) return null;
  const issue = await api.openIssue(decision.issue.title, decision.issue.description);
  return `Opened ${ISSUE_PREFIX}-${issue.number}: ${issue.title}`;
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

async function handleTeam({ api, think, knowledge }: Deps, s: Snapshot, item: TeamInboxItem): Promise<void> {
  if (!isPerson(s, item.actorId)) return;
  const { issue, parentId, name } = placeOf(s, item);
  const all = item.threadId ? await api.thread(item.channelId, item.threadId) : await api.recent(item.channelId, RECENT);
  // Up to the message this is about: a busy channel has moved on by now.
  const { cause } = item;
  const end = cause.kind === "message" ? all.findIndex((m) => m.id === cause.messageId) : -1;
  const messages = end < 0 ? all : all.slice(0, end + 1);
  const decision = await think(teamTask(s, knowledge, { place: name, issue, messages }));
  const opened = await openIssue(api, decision);
  const body = [decision.message, opened].filter(Boolean).join("\n\n");
  if (body) await api.say(item.channelId, body, parentId, clientIdFor(item, "say"));
}

async function handleSupport({ api, think, knowledge }: Deps, s: Snapshot, item: InboxItem, id: string): Promise<void> {
  const conversation = s.conversations.find((c) => c.id === id);
  if (conversation?.status !== "open") return;
  const messages = await api.support(id);
  const last = messages[messages.length - 1];
  const needsUs = last?.kind === "customer" || (last?.kind === "note" && isPerson(s, last.authorId));
  if (!needsUs) return;
  const customer = customerOf(s, conversation.contactId);
  const decision = await think(supportTask(s, knowledge, { customer, draft: conversation.draft?.body ?? null, messages }));
  const opened = await openIssue(api, decision);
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
