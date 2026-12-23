/**
 * Wire protocol shared by the server and every client.
 *
 * Mutations go over HTTP. Every resulting change is appended to the server's
 * event log and pushed to connected clients over a WebSocket as a SyncFrame.
 * Clients track the last `seq` they applied and reconnect with it to receive
 * anything they missed.
 */
import { z } from "zod";

export const User = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
});
export type User = z.infer<typeof User>;

export const Channel = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
});
export type Channel = z.infer<typeof Channel>;

export const Message = z.object({
  id: z.string(),
  channelId: z.string(),
  authorId: z.string(),
  body: z.string(),
  /** Set for thread replies. Threads are one level deep. */
  parentId: z.string().nullable(),
  /** Idempotency key chosen by the sending client; matches its pending copy. */
  clientId: z.string().nullable(),
  replyCount: z.number(),
  createdAt: z.number(),
  editedAt: z.number().nullable(),
});
export type Message = z.infer<typeof Message>;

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

export type AuthConfig = { devLogin: boolean };

export const CreateChannelRequest = z.object({ name: ChannelName });

export const MAX_MESSAGE_LENGTH = 10_000;

export const SendMessageRequest = z.object({
  body: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
  parentId: z.string().nullable().optional(),
  clientId: z.string().min(1).max(64),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

export const Snapshot = z.object({
  me: User,
  users: z.array(User),
  channels: z.array(Channel),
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
]);
export type ServerEvent = z.infer<typeof ServerEvent>;

export const SyncFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event"), seq: z.number(), event: ServerEvent }),
  /** The requested cursor can't be served; reload state, then reconnect. */
  z.object({ type: z.literal("reset") }),
]);
export type SyncFrame = z.infer<typeof SyncFrame>;

export const SESSION_COOKIE = "kaisha_session";
