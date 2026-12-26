/** The sound and pictures of calls, which LiveKit carries. It knows who is in which room; `calls.ts` decides what that means. */
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";

export interface Voice {
  /** Where browsers connect. */
  url: string;
  /** Makes sure the call has a room, and returns what lets someone into it. */
  admit: (callId: string, userId: string) => Promise<string>;
  /** Who is connected. Nobody if the room is gone. */
  present: (callId: string) => Promise<readonly string[]>;
  remove: (callId: string, userId: string) => Promise<void>;
  end: (callId: string) => Promise<void>;
}

const isNotFound = (err: unknown): boolean => (err as { code?: unknown }).code === "not_found";

async function ifThere<T>(asking: Promise<T>, otherwise: T): Promise<T> {
  try {
    return await asking;
  } catch (err) {
    if (isNotFound(err)) return otherwise;
    throw err;
  }
}

export function liveKit(opts: { url: string; api: string; key: string; secret: string }): Voice {
  const rooms = new RoomServiceClient(opts.api, opts.key, opts.secret);
  return {
    url: opts.url,
    admit: async (callId, userId) => {
      await rooms.createRoom({ name: callId, emptyTimeout: 60, departureTimeout: 30 });
      // It's only for connecting now. LiveKit renews it for whoever is in.
      const token = new AccessToken(opts.key, opts.secret, { identity: userId, ttl: "1m" });
      token.addGrant({ roomJoin: true, room: callId, canPublishSources: [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO], canPublishData: false });
      return token.toJwt();
    },
    present: async (callId) => (await ifThere(rooms.listParticipants(callId), [])).map((p) => p.identity),
    remove: async (callId, userId) => void (await ifThere(rooms.removeParticipant(callId, userId), undefined)),
    end: async (callId) => void (await ifThere(rooms.deleteRoom(callId), undefined)),
  };
}
