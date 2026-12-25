/**
 * Wire protocol shared by the server and every client.
 *
 * Mutations go over HTTP. Every resulting change is appended to the server's
 * event log and pushed to connected clients over a WebSocket as a SyncFrame.
 * Clients track the last `seq` they applied and reconnect with it to receive
 * anything they missed.
 */
import { z } from "zod";

// --- What the team's text can name, besides people and issues ---

/**
 * A company, someone there, a request or a resource, as it's kept in text: `<company:id>`. It's
 * shown by the name it has now, and text can be seen by agents that may not know who the
 * customers are. They get, and may write, `<company:id|name>`, of which the name is dropped.
 */
export type Ref = Readonly<{ kind: "company" | "person" | "request" | "resource"; id: string }>;
export const REF = /<(?<refKind>company|person|request|resource):(?<refId>[a-z0-9]+)(?:\|[^<>\n]*)?>/;
const REFS = new RegExp(REF, "g");

export const refTo = ({ kind, id }: Ref): string => `<${kind}:${id}>`;

export const replaceRefs = (text: string, write: (ref: Ref) => string): string =>
  text.replace(REFS, (_, kind: Ref["kind"], id: string) => write({ kind, id }));

export const hasRefs = (text: string): boolean => REF.test(text);

const withoutNames = (text: string): string => replaceRefs(text, refTo);

export const User = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  /** For an agent, the person it belongs to. */
  agentOf: z.string().nullable().default(null),
  /** An agent that was removed. What it wrote stays. */
  removed: z.boolean().default(false),
});
export type User = z.infer<typeof User>;

export const Channel = z.object({
  id: z.string(),
  name: z.string(),
  /** User ids for a direct conversation; null for a channel open to everyone. */
  members: z.array(z.string()).nullable().default(null),
  createdAt: z.number(),
});
export type Channel = z.infer<typeof Channel>;

export const Attachment = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  size: z.number(),
  /** Video and audio take a moment before they can be played, and then another before their transcript is there. */
  state: z.enum(["processing", "transcribing", "ready"]).default("ready"),
  /** What's said in it, as well as a computer can tell. Null if that isn't known, or nothing is said. */
  transcript: z.string().nullable().default(null),
});
export type Attachment = z.infer<typeof Attachment>;

/** A message in a few words where there's no room for it: what it says, aloud if it's a voice note. */
export const wordsOf = ({ body, attachments }: Pick<Message, "body" | "attachments">): string =>
  body || attachments.map((a) => a.transcript ?? a.name).join(", ");

/** A file, for an agent. It asks to see a picture by its id. */
export function describeFile({ id, name, type, state, transcript }: Attachment): string {
  if (showAs({ type, state }) === "image") return `[picture: ${name}, file ${id}]`;
  if (!/^(audio|video)\//.test(type)) return `[file: ${name}]`;
  if (state !== "ready") return `[recording: ${name}, still being written out: look again in a minute]`;
  return transcript ? `[recording: ${name}, in which is said: "${transcript}"]` : `[recording: ${name}, without a transcript]`;
}

/** What the app does with a file. The server only lets a browser open what isn't a download. */
export function showAs({ type, state }: Pick<Attachment, "type" | "state">): "image" | "video" | "audio" | "download" {
  if (state === "processing") return "download";
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(type)) return "image";
  if (/^video\/(mp4|webm)$/.test(type)) return "video";
  return /^audio\/(mp4|mpeg|flac|wav|x-wav|ogg|webm)$/.test(type) ? "audio" : "download";
}

export const Reaction = z.object({ emoji: z.string(), userIds: z.array(z.string()) });
export type Reaction = z.infer<typeof Reaction>;

/** Fields added after the first release have defaults so older logged events still parse. */
export const Message = z.object({
  id: z.string(),
  /** Grows with every change to this message; the highest version is the newest. */
  version: z.number().default(1),
  /** The channel, direct conversation or issue discussion it belongs to. */
  channelId: z.string(),
  authorId: z.string(),
  body: z.string(),
  /** Set for thread replies. Threads are one level deep. */
  parentId: z.string().nullable(),
  /** Idempotency key chosen by the sending client; matches its pending copy. */
  clientId: z.string().nullable(),
  replyCount: z.number(),
  /** Ids of the users this message @mentions. */
  mentions: z.array(z.string()).default([]),
  reactions: z.array(Reaction).default([]),
  attachments: z.array(Attachment).default([]),
  createdAt: z.number(),
  editedAt: z.number().nullable(),
  /** Deleted messages keep their place (for their thread) but lose their content. */
  deletedAt: z.number().nullable().default(null),
});
export type Message = z.infer<typeof Message>;

/** People talking in a channel or a direct conversation, which has one call at a time. */
export const Call = z.object({
  id: z.string(),
  version: z.number(),
  channelId: z.string(),
  startedBy: z.string(),
  startedAt: z.number(),
  /** Ids of who's in it now. */
  present: z.array(z.string()),
  /** Ids of everyone who has been in it. */
  joined: z.array(z.string()),
  endedAt: z.number().nullable(),
});
export type Call = z.infer<typeof Call>;

export const ISSUE_PREFIX = "KAI";

export const IssueStatus = z.enum(["backlog", "todo", "in_progress", "done", "canceled"]);
export type IssueStatus = z.infer<typeof IssueStatus>;

export const IssuePriority = z.enum(["urgent", "high", "medium", "low", "none"]);
export type IssuePriority = z.infer<typeof IssuePriority>;

export const Issue = z.object({
  id: z.string(),
  version: z.number(),
  /** Shown as KAI-<number>. */
  number: z.number(),
  title: z.string(),
  description: z.string(),
  status: IssueStatus,
  priority: IssuePriority,
  assigneeId: z.string().nullable(),
  labels: z.array(z.string()),
  creatorId: z.string(),
  /** Comments are messages in this channel. */
  channelId: z.string(),
  /** The message this issue was made from. */
  source: z.object({ channelId: z.string(), messageId: z.string() }).nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Issue = z.infer<typeof Issue>;

/** A branch, or a commit for an issue made straight on the main branch. */
export const CodeChange = z.object({
  id: z.string(),
  version: z.number(),
  /** "owner/name" */
  repo: z.string(),
  branch: z.string(),
  /** The commit whose tests count. Once landed, that's the main branch's. */
  sha: z.string(),
  /** The latest commit's first line. */
  title: z.string(),
  url: z.string(),
  /** Numbers of the issues it's for, if any. */
  issues: z.array(z.number()),
  state: z.enum(["open", "landed", "deleted"]),
  checks: z.enum(["none", "running", "passed", "failed"]),
  /** Who pushed it, as GitHub knows them. */
  by: z.string(),
  at: z.number(),
  /** When it was first pushed. */
  since: z.number().default(0),
  /** What landed is running for real. Only means something in repositories that say what's live. */
  isLive: z.boolean().default(false),
  /** Someone asked for it to land. While it's open, it does so once its tests pass. */
  landing: z.object({ by: z.string(), at: z.number() }).nullable().default(null),
});
export type CodeChange = z.infer<typeof CodeChange>;

/** How a repository's main branch is doing. Only for those that have had code for an issue: the team works there. */
export const CodeRepo = z.object({
  /** "owner/name" */
  name: z.string(),
  version: z.number(),
  branch: z.string(),
  /** Its latest commit. */
  sha: z.string(),
  title: z.string(),
  by: z.string(),
  at: z.number(),
  checks: CodeChange.shape.checks,
  /** The commit that's running for real, once someone has said so. */
  live: z.object({ sha: z.string(), at: z.number() }).nullable().default(null),
});
export type CodeRepo = z.infer<typeof CodeRepo>;

/** What someone hasn't seen in a channel. */
export const Unread = z.object({ count: z.number(), mentions: z.number() });
export type Unread = z.infer<typeof Unread>;

export const InboxState = z.enum(["unread", "read", "done"]);
export type InboxState = z.infer<typeof InboxState>;

/** Something that needs someone: one per conversation, thread, mention or issue. New activity reopens it. */
const inboxItem = {
  id: z.string(),
  version: z.number(),
  state: InboxState,
  /** When the latest activity happened. Grows with each one, so it also identifies what the user has seen. */
  at: z.number(),
};
export const TeamInboxItem = z.object({
  ...inboxItem,
  /** Whose activity it was. */
  actorId: z.string(),
  /** The channel, direct conversation or issue discussion it's in. */
  channelId: z.string(),
  threadId: z.string().nullable(),
  cause: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("message"),
      reason: z.enum(["dm", "mention", "reply", "comment"]),
      messageId: z.string(),
    }),
    z.object({ kind: z.literal("assigned") }),
    /** In the description of an issue. */
    z.object({ kind: z.literal("named") }),
  ]),
});
export type TeamInboxItem = z.infer<typeof TeamInboxItem>;

/** Someone named them in a resource. */
export const ResourceInboxItem = z.object({
  ...inboxItem,
  /** Who did. */
  actorId: z.string(),
  cause: z.object({ kind: z.literal("resource"), resourceId: z.string() }),
});
export type ResourceInboxItem = z.infer<typeof ResourceInboxItem>;

export const EmailInboxItem = z.object({
  ...inboxItem,
  cause: z.object({
    kind: z.literal("email"),
    mailThreadId: z.string(),
    from: z.string(),
    subject: z.string(),
    preview: z.string(),
  }),
});
export type EmailInboxItem = z.infer<typeof EmailInboxItem>;

export const SupportInboxItem = z.object({
  ...inboxItem,
  cause: z.object({
    kind: z.literal("support"),
    conversationId: z.string(),
    title: z.string(),
    preview: z.string(),
  }),
});
export type SupportInboxItem = z.infer<typeof SupportInboxItem>;

/** Code for an issue is stuck: its tests failed, or it conflicts with the main branch. Done by itself once it isn't. */
export const CodeInboxItem = z.object({
  ...inboxItem,
  cause: z.object({
    kind: z.literal("checks"),
    problem: z.enum(["tests", "conflict"]).default("tests"),
    /** Null for a branch that's about no issue. */
    issueNumber: z.number().nullable(),
    repo: z.string(),
    branch: z.string(),
    /** Where to see what failed. */
    url: z.string(),
  }),
});
export type CodeInboxItem = z.infer<typeof CodeInboxItem>;

/** A main branch is broken, so nobody can land. Done by itself once it's fixed. */
export const MainInboxItem = z.object({
  ...inboxItem,
  cause: z.object({
    kind: z.literal("main"),
    repo: z.string(),
    /** The commit that came in last, and whose it is. */
    title: z.string(),
    by: z.string(),
    url: z.string(),
  }),
});
export type MainInboxItem = z.infer<typeof MainInboxItem>;

export const InboxItem = z.union([TeamInboxItem, ResourceInboxItem, EmailInboxItem, SupportInboxItem, CodeInboxItem, MainInboxItem]);
export type InboxItem = z.infer<typeof InboxItem>;

export const MailAddress = z.object({ name: z.string(), address: z.string() });
export type MailAddress = z.infer<typeof MailAddress>;

export const MailMessage = z.object({
  id: z.string(),
  from: MailAddress,
  to: z.array(MailAddress),
  cc: z.array(MailAddress),
  /** Where the sender wants replies, when that isn't `from`. */
  replyTo: z.array(MailAddress),
  subject: z.string(),
  at: z.number(),
  text: z.string(),
  /** Untrusted. Only ever show it sandboxed. */
  html: z.string().nullable(),
  /** Fetched by position. */
  attachments: z.array(z.object({ name: z.string(), type: z.string(), size: z.number() })),
  /** Sent by the mailbox's owner. */
  outgoing: z.boolean(),
  seen: z.boolean(),
});
export type MailMessage = z.infer<typeof MailMessage>;

/** An email conversation as shown in lists. */
export const MailThread = z.object({
  id: z.string(),
  from: z.string(),
  subject: z.string(),
  preview: z.string(),
  at: z.number(),
  count: z.number(),
  unread: z.boolean(),
});
export type MailThread = z.infer<typeof MailThread>;

export const Company = z.object({ id: z.string(), version: z.number(), name: z.string() });
export type Company = z.infer<typeof Company>;

/** Someone at a customer. Never a `User`: they can only reach the support page. */
export const Contact = z.object({
  id: z.string(),
  version: z.number(),
  companyId: z.string(),
  name: z.string(),
  email: z.string(),
  canSignIn: z.boolean(),
});
export type Contact = z.infer<typeof Contact>;

/** A document in Markdown that the team keeps. */
export const Resource = z.object({
  id: z.string(),
  version: z.number(),
  title: z.string(),
  body: z.string(),
  creatorId: z.string(),
  /** Who changed it last. */
  editorId: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Resource = z.infer<typeof Resource>;

export const ConversationStatus = z.enum(["open", "closed"]);
export type ConversationStatus = z.infer<typeof ConversationStatus>;

/** A reply waiting for someone to send, change or discard it. */
export const Draft = z.object({ authorId: z.string(), body: z.string(), createdAt: z.number() });
export type Draft = z.infer<typeof Draft>;

/** A customer's support request. Only `draft` is internal; notes never show in any of these fields. */
export const Conversation = z.object({
  id: z.string(),
  version: z.number(),
  contactId: z.string(),
  subject: z.string(),
  status: ConversationStatus,
  /** The latest message, and when it was written. */
  preview: z.string(),
  at: z.number(),
  /** The customer wrote last. */
  waiting: z.boolean(),
  createdAt: z.number(),
  draft: Draft.nullable().default(null),
});
export type Conversation = z.infer<typeof Conversation>;

export const SupportMessage = z.object({
  id: z.string(),
  /** Grows with every change: a recording that's ready, a file that's deleted. */
  version: z.number().default(1),
  conversationId: z.string(),
  /** From the customer, an answer to them, or a note only the team sees. */
  kind: z.enum(["customer", "reply", "note"]),
  /** A contact's id if it's from the customer, otherwise a user's. */
  authorId: z.string(),
  clientId: z.string(),
  body: z.string(),
  createdAt: z.number(),
  /** Who wrote the draft this was sent from. */
  draftedBy: z.string().nullable().default(null),
  attachments: z.array(Attachment).default([]),
});
export type SupportMessage = z.infer<typeof SupportMessage>;

export const ChannelName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,79}$/,
    "Channel names use lowercase letters, numbers, - and _ (max 80)",
  );

/** Names double as @mention handles, so they contain no spaces. */
export const UserName = z
  .string()
  .trim()
  .regex(
    /^[\p{L}\p{N}]([\p{L}\p{N}._-]{0,38}[\p{L}\p{N}])?$/u,
    "Names use letters, numbers, . - and _ with no spaces (max 40)",
  );

export const DevLoginRequest = z.object({ name: UserName });

export const LinkRequest = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address")) });

export const VerifyLinkRequest = z.object({ token: z.string().min(1).max(200) });

export const RenameRequest = z.object({ name: UserName });

/** Every agent can use chat and issues. These are what its person can add. */
export const AgentAccess = z.object({
  /** Customers and their requests. `draft` leaves sending to a person; `answer` writes to customers directly. */
  support: z.enum(["none", "draft", "answer"]),
  /** Its person's own email: reading and sending. */
  email: z.boolean(),
});
export type AgentAccess = z.infer<typeof AgentAccess>;

export const CreateAgentRequest = z.object({ name: UserName, access: AgentAccess.default({ support: "none", email: false }) });
export const UpdateAgentRequest = z.object({ access: AgentAccess });

export const CreateChannelRequest = z.object({ name: ChannelName });

export const MAX_MESSAGE_LENGTH = 10_000;

export const SendMessageRequest = z
  .object({
    body: z.string().trim().overwrite(withoutNames).max(MAX_MESSAGE_LENGTH),
    parentId: z.string().nullable().optional(),
    clientId: z.string().min(1).max(64),
    attachmentIds: z.array(z.string()).max(10).default([]),
  })
  .refine((m) => m.body !== "" || m.attachmentIds.length > 0, "Write a message or attach a file");

export const EditMessageRequest = z.object({ body: z.string().trim().overwrite(withoutNames).min(1).max(MAX_MESSAGE_LENGTH) });

export const Emoji = z
  .string()
  .max(32)
  .regex(/^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]*$/u, "Not an emoji");

export const OpenDmRequest = z.object({ userId: z.string() });

export const MAX_FILE_BYTES = 200 * 1024 * 1024;
export const MAX_FILE_LABEL = "200 MB";

const issueFields = {
  title: z.string().trim().min(1, "Give the issue a title").max(300),
  description: z.string().trim().overwrite(withoutNames).max(50_000),
  status: IssueStatus,
  priority: IssuePriority,
  assigneeId: z.string().nullable(),
  labels: z.array(z.string().trim().toLowerCase().min(1).max(40)).max(20),
};

export const CreateIssueRequest = z.object({
  title: issueFields.title,
  description: issueFields.description.default(""),
  status: IssueStatus.default("todo"),
  priority: IssuePriority.default("none"),
  assigneeId: issueFields.assigneeId.default(null),
  labels: issueFields.labels.default([]),
  source: Issue.shape.source.default(null),
});
export type NewIssue = z.input<typeof CreateIssueRequest>;

export const UpdateIssueRequest = z.object(issueFields).partial();
export type IssuePatch = z.infer<typeof UpdateIssueRequest>;

const resourceFields = {
  title: z.string().trim().min(1, "Give it a title").max(200).regex(/^[^\r\n]*$/, "Titles are one line"),
  // Not trimmed: it's saved while someone is typing.
  body: z.string().overwrite(withoutNames).max(200_000, "This is too long to save. Split it in two."),
};
export const CreateResourceRequest = z.object({ title: resourceFields.title, body: resourceFields.body.default("") });
/** `basedOn` is the version whose body was changed. It's refused if someone has changed the body since. */
export const UpdateResourceRequest = z.object({
  title: resourceFields.title.optional(),
  text: z.object({ body: resourceFields.body, basedOn: z.number() }).optional(),
});

/** Ignored if there has been newer activity than `at`, so nothing unseen gets marked. */
export const UpdateInboxRequest = z.object({ state: InboxState, at: z.number() });

const EmailAddress = z.string().trim().max(254).pipe(z.email("Enter a valid email address"));

export const SendMailRequest = z.object({
  /** Idempotency key: the same one never sends twice. */
  clientId: z.string().min(1).max(64),
  to: z.array(EmailAddress).min(1, "Add someone to send it to").max(50),
  cc: z.array(EmailAddress).max(50).default([]),
  subject: z.string().trim().max(500).regex(/^[^\r\n]*$/, "Subjects are one line"),
  body: z.string().trim().min(1, "Write something first").max(100_000),
  /** The message this answers. */
  replyToId: z.string().nullable().default(null),
});
export type OutgoingMail = z.input<typeof SendMailRequest>;

const PersonName = z.string().trim().min(1, "Enter a name").max(80).regex(/^[^\r\n]*$/, "Names are one line");

/** Adds someone to the company with that name, which is created if it's new. */
export const AddCustomerRequest = z.object({ company: PersonName, name: PersonName, email: EmailAddress });
export type NewCustomer = z.input<typeof AddCustomerRequest>;

export const UpdateCompanyRequest = z.object({ name: PersonName });

export const UpdateContactRequest = z.object({ name: PersonName, email: EmailAddress, canSignIn: z.boolean() }).partial();
export type ContactPatch = z.input<typeof UpdateContactRequest>;

export const UpdateConversationRequest = z.object({ status: ConversationStatus });

const supportText = {
  clientId: z.string().min(1).max(64),
  body: z.string().trim().min(1, "Write something first").max(MAX_MESSAGE_LENGTH),
};
const withFiles = {
  clientId: supportText.clientId,
  body: z.string().trim().overwrite(withoutNames).max(MAX_MESSAGE_LENGTH),
  attachmentIds: z.array(z.string()).max(10).default([]),
};
const saysSomething = (m: { body: string; attachmentIds: readonly string[] }) => m.body !== "" || m.attachmentIds.length > 0;
/** From a customer: a new request, or more on one they have. */
export const CustomerMessageRequest = z.object(withFiles).refine(saysSomething, "Write something or add a file");
export const AnswerRequest = z.object({
  ...withFiles,
  kind: z.enum(["reply", "note"]),
  /** Sends the waiting draft, as it is or changed. Refused if someone already dealt with it. */
  fromDraft: z.boolean().default(false),
}).refine(saysSomething, "Write something or add a file");
export const DraftRequest = z.object({ body: supportText.body });

/** A browser's PushSubscription, as JSON. */
export const PushSubscriptionRequest = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2000),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(200) }),
});
export type PushSubscriptionRequest = z.infer<typeof PushSubscriptionRequest>;

// --- Responses ---

export const UserResponse = z.object({ user: User });
export const Agent = z.object({ user: User, access: AgentAccess, lastUsedAt: z.number().nullable() });
export type Agent = z.infer<typeof Agent>;
export const AgentsResponse = z.object({ agents: z.array(Agent) });
export const AgentResponse = z.object({ agent: Agent });
/** The key is only ever shown here. */
export const NewKeyResponse = z.object({ agent: Agent, key: z.string() });
export const ChannelResponse = z.object({ channel: Channel });
export const MessageResponse = z.object({ message: Message });
export const IssueResponse = z.object({ issue: Issue });
export const ResourceResponse = z.object({ resource: Resource });
export const InboxItemResponse = z.object({ item: InboxItem });
/** Where to connect with a LiveKit client, and what lets this person in. It has to be used within a minute. */
export const JoinCallResponse = z.object({ call: Call, url: z.string(), token: z.string() });
export type JoinCallResponse = z.infer<typeof JoinCallResponse>;
export const AlertsResponse = z.object({ alerts: z.array(z.string()) });
export const PushKeyResponse = z.object({ key: z.string() });
export const AttachmentResponse = z.object({ attachment: Attachment });
export const SearchResponse = z.object({ messages: z.array(Message), mail: z.array(MailThread).default([]) });
export type SearchResponse = z.infer<typeof SearchResponse>;
/** Somewhere something is named: in a message, an issue's description, a note on a request or a resource. */
export const NamedIn = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), message: Message }),
  z.object({ kind: z.literal("issue"), issue: Issue }),
  z.object({ kind: z.literal("note"), note: SupportMessage }),
  z.object({ kind: z.literal("resource"), resource: Resource }),
]);
export type NamedIn = z.infer<typeof NamedIn>;
export const MentionsResponse = z.object({ mentions: z.array(NamedIn) });
export const MailThreadsResponse = z.object({ threads: z.array(MailThread), hasMore: z.boolean() });
export type MailThreadsResponse = z.infer<typeof MailThreadsResponse>;
export const MailThreadResponse = z.object({ messages: z.array(MailMessage) });
export const CustomerResponse = z.object({ company: Company, contact: Contact });
export const CompanyResponse = z.object({ company: Company });
export const ContactResponse = z.object({ contact: Contact });
export const ConversationResponse = z.object({ conversation: Conversation });
export const SupportMessageResponse = z.object({ message: SupportMessage });
export const SupportMessagesResponse = z.object({ messages: z.array(SupportMessage) });

// What the support page gets: only the customer's own requests, and nothing internal.

export const SupportConfig = z.object({
  name: z.string(),
  /** Shown where customers write, e.g. what not to send. */
  hint: z.string(),
});
export type SupportConfig = z.infer<typeof SupportConfig>;
export const SupportRequest = Conversation.pick({ id: true, subject: true, status: true, preview: true, at: true, waiting: true });
export type SupportRequest = z.infer<typeof SupportRequest>;
export const SupportHome = z.object({ name: z.string(), requests: z.array(SupportRequest) });
export type SupportHome = z.infer<typeof SupportHome>;
export const SupportThread = z.object({
  request: SupportRequest,
  messages: z.array(
    z.object({
      id: z.string(),
      mine: z.boolean(),
      author: z.string(),
      clientId: z.string(),
      body: z.string(),
      attachments: z.array(Attachment).default([]),
      createdAt: z.number(),
    }),
  ),
});
export type SupportThread = z.infer<typeof SupportThread>;

export const AuthConfig = z.object({ devLogin: z.boolean() });
export type AuthConfig = z.infer<typeof AuthConfig>;

/** What isn't done yet, and the messages it refers to. */
export const Inbox = z.object({ items: z.array(InboxItem), messages: z.array(Message) });
export type Inbox = z.infer<typeof Inbox>;

export const Snapshot = z.object({
  me: User,
  users: z.array(User),
  channels: z.array(Channel),
  issues: z.array(Issue),
  /** Keyed by channel id; channels with nothing new are left out. */
  unread: z.record(z.string(), Unread),
  inbox: Inbox.default({ items: [], messages: [] }),
  /** The user's connected email address. */
  mailbox: z.string().nullable().default(null),
  companies: z.array(Company).default([]),
  contacts: z.array(Contact).default([]),
  conversations: z.array(Conversation).default([]),
  resources: z.array(Resource).default([]),
  code: z.array(CodeChange).default([]),
  repos: z.array(CodeRepo).default([]),
  /** The channels that ring this person's phone, or null if there's no phone to ring. */
  alerts: z.array(z.string()).nullable().default(null),
  /** The calls going on, or null where calls aren't set up. */
  calls: z.array(Call).nullable().default(null),
  /** Last event in the log when this snapshot was taken. */
  seq: z.number(),
});
export type Snapshot = z.infer<typeof Snapshot>;

export const MessagePage = z.object({
  messages: z.array(Message),
  /** True when older messages exist before the first one returned. */
  hasMore: z.boolean(),
});
export type MessagePage = z.infer<typeof MessagePage>;

export const ServerEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user.joined"), user: User }),
  z.object({ type: z.literal("user.updated"), user: User }),
  z.object({ type: z.literal("channel.created"), channel: Channel }),
  z.object({ type: z.literal("message.created"), message: Message }),
  z.object({ type: z.literal("message.updated"), message: Message }),
  /** Sent only to the reader, so their other devices clear the badge too. */
  z.object({ type: z.literal("channel.read"), channelId: z.string() }),
  z.object({ type: z.literal("issue.created"), issue: Issue }),
  z.object({ type: z.literal("issue.updated"), issue: Issue }),
  /** Sent only to the item's owner. */
  z.object({ type: z.literal("inbox.updated"), item: InboxItem }),
  /** Email arrived or changed. Sent only to the mailbox's owner, who reloads what they have open. */
  z.object({ type: z.literal("mail.changed"), threadIds: z.array(z.string()) }),
  z.object({ type: z.literal("company.saved"), company: Company }),
  z.object({ type: z.literal("contact.saved"), contact: Contact }),
  z.object({ type: z.literal("conversation.saved"), conversation: Conversation }),
  z.object({ type: z.literal("support.message"), message: SupportMessage }),
  z.object({ type: z.literal("resource.saved"), resource: Resource }),
  z.object({ type: z.literal("resource.removed"), resourceId: z.string() }),
  z.object({ type: z.literal("code.saved"), change: CodeChange }),
  z.object({ type: z.literal("repo.saved"), repo: CodeRepo }),
  /** Every channel that rings their phone. Sent only to that person. */
  z.object({ type: z.literal("alerts.changed"), channelIds: z.array(z.string()) }),
  /** Someone started, joined or left a call, or it ended. */
  z.object({ type: z.literal("call.changed"), call: Call }),
]);
export type ServerEvent = z.infer<typeof ServerEvent>;

export const SyncFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event"), seq: z.number(), event: ServerEvent }),
  /** The requested cursor can't be served; reload state, then reconnect. */
  z.object({ type: z.literal("reset") }),
]);
export type SyncFrame = z.infer<typeof SyncFrame>;

/** The connection to GitHub: its app, and the repositories it was given. */
export const GitHubStatus = z.object({
  app: z.object({ name: z.string(), url: z.string(), installUrl: z.string() }).nullable(),
  repos: z.array(z.object({ name: z.string(), private: z.boolean() })),
});
export type GitHubStatus = z.infer<typeof GitHubStatus>;

/** Sets whether a branch should land, so repeating it is harmless. */
export const LandRequest = z.object({ id: z.string(), landing: z.boolean() });
/** `commit` can be a branch or a short hash. */
export const LiveRequest = z.object({ repo: z.string().min(1), commit: z.string().min(1).max(200) });
export const CodeRepoResponse = z.object({ repo: CodeRepo });
export const CodeChangeResponse = z.object({ change: CodeChange });

/** What a browser posts to GitHub, as a form, to make the app. */
export const GitHubSetup = z.object({ action: z.string(), manifest: z.string() });
export type GitHubSetup = z.infer<typeof GitHubSetup>;

/** What happened after a point in the event log, for clients that ask instead of listening. */
export const EventsResponse = z.object({ frames: z.array(SyncFrame), seq: z.number() });
export type EventsResponse = z.infer<typeof EventsResponse>;

export const SESSION_COOKIE = "kaisha_session";
/** A customer's session. Only the support page's routes ever read it. */
export const SUPPORT_COOKIE = "kaisha_support";

// --- Mentions ---

/** Matches @name, but not the middle of an email address. */
export const MENTION = /(?<![\p{L}\p{N}._-])@([\p{L}\p{N}](?:[\p{L}\p{N}._-]*[\p{L}\p{N}])?)/gu;

export function mentionedUserIds(body: string, users: readonly User[]): string[] {
  const names = new Set([...body.matchAll(MENTION)].map((m) => m[1]!.toLowerCase()));
  return users.filter((u) => names.has(u.name.toLowerCase())).map((u) => u.id);
}

const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;

/** Ids of whom a Markdown text names. In code, an @ is just an @. */
export const namedInMarkdown = (text: string, users: readonly User[]): readonly string[] =>
  mentionedUserIds(text.replace(CODE_BLOCK, "").replace(/`[^`\n]+`/g, ""), users);

/** Who a change to a Markdown text names that it didn't before, other than whoever made it. */
export function newlyNamed(before: string, after: string, users: readonly User[], actorId: string): readonly string[] {
  const already = namedInMarkdown(before, users);
  return namedInMarkdown(after, users).filter((id) => id !== actorId && !already.includes(id));
}

/** The first line that names someone, without what makes it a heading or a list item. Empty if none does. */
export function lineNaming(text: string, user: User): string {
  const line = text.replace(CODE_BLOCK, "").split("\n").find((l) => namedInMarkdown(l, [user]).length > 0) ?? "";
  return line.replace(/^\s*(?:(?:#+|>|[-*+]|\d+\.)\s+)*(?:\[[ xX]\]\s+)?/, "").trim();
}

/** Numbers of the issues a text names. */
export const issuesNamedIn = (text: string): readonly number[] =>
  [...text.matchAll(new RegExp(`\\b${ISSUE_PREFIX}-(\\d+)\\b`, "g"))].map((m) => Number(m[1]));

type Found<T> = T | null | undefined;
export type FindNamed = Readonly<{
  company: (id: string) => Found<Company>;
  contact: (id: string) => Found<Contact>;
  conversation: (id: string) => Found<Conversation>;
  resource: (id: string) => Found<Resource>;
}>;

/** "Acme", "Jo (Acme)", what a request is about or a resource's title. Null if it isn't there, or not for whoever asks. */
export function refName({ kind, id }: Ref, find: FindNamed): string | null {
  if (kind === "company") return find.company(id)?.name ?? null;
  if (kind === "resource") return find.resource(id)?.title ?? null;
  if (kind === "request") return find.conversation(id)?.subject ?? null;
  const contact = find.contact(id);
  return contact ? `${contact.name} (${find.company(contact.companyId)?.name})` : null;
}

/** What to call something that has no name to show. */
export const unnamed = ({ kind }: Ref): string => (kind === "resource" ? "a deleted resource" : "a customer");

/** The text as an agent gets it: with the names of what it may know about. */
export function forAgent(s: Pick<Snapshot, "companies" | "contacts" | "conversations" | "resources">, text: string): string {
  const find: FindNamed = {
    company: (id) => s.companies.find((c) => c.id === id),
    contact: (id) => s.contacts.find((c) => c.id === id),
    conversation: (id) => s.conversations.find((c) => c.id === id),
    resource: (id) => s.resources.find((r) => r.id === id),
  };
  return replaceRefs(text, (ref) => {
    const name = refName(ref, find)?.replace(/[<>|\s]+/g, " ");
    return name ? `<${ref.kind}:${ref.id}|${name}>` : refTo(ref);
  });
}
