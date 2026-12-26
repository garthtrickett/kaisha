/**
 * This window's side of a call: microphone, camera and screen, the connection to LiveKit, and what the others send.
 * Who may be called and what a call means to the team is in the client's state; this is only about hardware.
 */
import type { KaishaClient } from "@kaisha/client";
import type { LocalAudioTrack, Participant, RemoteTrack, Room, Track as AnyTrack } from "livekit-client";

export type Talker = Readonly<{ id: string; isMuted: boolean; isSpeaking: boolean }>;
/** Someone's camera or screen, also your own. */
export type Picture = Readonly<{ key: string; userId: string; kind: "camera" | "screen"; isMine: boolean; track: AnyTrack }>;
export type Talk = Readonly<{
  channelId: string;
  /** Null until the server let us in. */
  callId: string | null;
  phase: "joining" | "on" | "reconnecting";
  isMuted: boolean;
  /** False while the browser waits for a tap before it plays anything. */
  canHear: boolean;
  isCameraOn: boolean;
  isSharing: boolean;
  /** The others. */
  talkers: readonly Talker[];
  /** Screens first, as they need the room. */
  pictures: readonly Picture[];
}>;

// It's big, and most visits don't need it.
const load = () => import("livekit-client");
export const prepareCalls = (): void => void load().catch(() => {});

/** Phones can't share their screen from a browser. */
export const canShare = (): boolean => typeof navigator.mediaDevices?.getDisplayMedia === "function";

const deviceProblem = (err: unknown, device: "camera" | "microphone", purpose: string): string | null =>
  (err as Error).name === "NotAllowedError"
    ? `Allow the ${device} for this site in your browser ${purpose}.`
    : (err as Error).name === "NotFoundError"
      ? `No ${device} was found.`
      : null;

const micProblem = (err: unknown): string =>
  deviceProblem(err, "microphone", "to talk") ?? ((err as Error).message || "The call couldn't be started. Try again.");

export class Voice {
  private talk: Talk | null = null;
  private readonly listeners = new Set<() => void>();
  /** Undoes whatever the current call has set up so far. */
  private cleanUp: (() => void)[] = [];
  private microphone: LocalAudioTrack | null = null;
  private room: Room | null = null;

  constructor(private readonly client: KaishaClient) {}

  getTalk = (): Talk | null => this.talk;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(talk: Talk | null): void {
    this.talk = talk;
    for (const l of this.listeners) l();
  }
  private patch(patch: Partial<Talk>): void {
    if (this.talk) this.set({ ...this.talk, ...patch });
  }

  /** Lets go of the microphone and the connection, whoever ended the call. */
  private close(): void {
    const undo = this.cleanUp;
    this.cleanUp = [];
    this.microphone = null;
    this.room = null;
    this.set(null);
    for (const f of undo.reverse()) f();
  }

  hangUp(): void {
    const callId = this.talk?.callId;
    this.close();
    if (callId) this.client.leaveCall(callId).catch(() => {}); // the server notices by itself, a bit later
  }

  setMuted(isMuted: boolean): void {
    this.patch({ isMuted });
    void (isMuted ? this.microphone?.mute() : this.microphone?.unmute());
  }

  startSound(): void {
    void this.room?.startAudio().catch(() => {});
  }

  async setCamera(isCameraOn: boolean): Promise<void> {
    const { room } = this;
    this.patch({ isCameraOn });
    await room?.localParticipant.setCameraEnabled(isCameraOn).catch((err: unknown) => {
      if (this.room !== room) return;
      this.patch({ isCameraOn: false });
      this.client.notify(deviceProblem(err, "camera", "to show yourself") ?? "The camera couldn't be started.");
    });
  }

  async setSharing(isSharing: boolean): Promise<void> {
    const { room } = this;
    await room?.localParticipant.setScreenShareEnabled(isSharing, { audio: true }).catch((err: unknown) => {
      if (this.room !== room || (err as Error).name === "NotAllowedError") return; // changed their mind
      this.client.notify("The screen couldn't be shared.");
    });
  }

  async join(channelId: string): Promise<void> {
    if (this.talk?.channelId === channelId) return;
    if (this.talk) this.hangUp();
    this.set({ channelId, callId: null, phase: "joining", isMuted: false, canHear: true, isCameraOn: false, isSharing: false, talkers: [], pictures: [] });
    const undo: (() => void)[] = [];
    this.cleanUp = undo;
    /** The user may have hung up, and even called someone else, while we waited. */
    const isGone = () => this.cleanUp !== undo;
    try {
      const lk = await load();
      const microphone = await lk.createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
      if (isGone()) return microphone.stop();
      undo.push(() => microphone.stop());
      this.microphone = microphone;

      const { call, url, token } = await this.client.joinCall(channelId);
      if (isGone()) return void this.client.leaveCall(call.id).catch(() => {});
      this.patch({ callId: call.id });

      // Sends and fetches pictures no bigger than anyone shows them.
      const room = new lk.Room({ adaptiveStream: true, dynacast: true });
      this.room = room;
      undo.push(() => void room.disconnect());
      this.follow(room, lk, isGone, undo);
      await room.connect(url, token);
      if (isGone()) return;
      await room.localParticipant.publishTrack(microphone);
      if (isGone()) return;
      if (this.talk?.isMuted) await microphone.mute();
      this.patch({ phase: "on" });
      undo.push(keepAwake());
    } catch (err) {
      if (isGone()) return;
      this.hangUp();
      this.client.notify(micProblem(err));
    }
  }

  private follow(room: Room, { RoomEvent, DisconnectReason, Track }: typeof import("livekit-client"), isGone: () => boolean, undo: (() => void)[]): void {
    const update = () => {
      if (isGone()) return;
      const others = [...room.remoteParticipants.values()];
      const picturesOf = (p: Participant): Picture[] =>
        ([["screen", Track.Source.ScreenShare], ["camera", Track.Source.Camera]] as const).flatMap(([kind, source]) => {
          const publication = p.getTrackPublication(source);
          if (!publication?.track || publication.isMuted) return [];
          return [{ key: publication.trackSid, userId: p.identity, kind, isMine: p.isLocal, track: publication.track }];
        });
      const pictures = [...others, room.localParticipant].flatMap(picturesOf);
      this.patch({
        talkers: others.map((p) => ({ id: p.identity, isMuted: !p.isMicrophoneEnabled, isSpeaking: p.isSpeaking })),
        pictures: [...pictures.filter((p) => p.kind === "screen"), ...pictures.filter((p) => p.kind === "camera")],
        isSharing: room.localParticipant.isScreenShareEnabled,
      });
    };
    for (const event of [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.TrackPublished, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished, RoomEvent.ActiveSpeakersChanged, RoomEvent.Connected] as const) {
      room.on(event, update);
    }
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind === Track.Kind.Audio) document.body.append(track.attach());
    });
    const silence = (track: RemoteTrack) => track.detach().forEach((el) => el.remove());
    room.on(RoomEvent.TrackUnsubscribed, silence);
    undo.push(() => room.remoteParticipants.forEach((p) => p.trackPublications.forEach((t) => t.track && silence(t.track as RemoteTrack))));
    // Some browsers only play sound after a tap, and the one on "Join" can be too long ago.
    const startSound = () => this.startSound();
    document.addEventListener("pointerdown", startSound);
    undo.push(() => document.removeEventListener("pointerdown", startSound));
    room.on(RoomEvent.AudioPlaybackStatusChanged, () => !isGone() && this.patch({ canHear: room.canPlaybackAudio }));
    room.on(RoomEvent.Reconnecting, () => !isGone() && this.patch({ phase: "reconnecting" }));
    room.on(RoomEvent.Reconnected, () => !isGone() && this.patch({ phase: "on" }));
    room.on(RoomEvent.Disconnected, (reason) => {
      if (isGone()) return;
      switch (reason) {
        case DisconnectReason.DUPLICATE_IDENTITY: // still in it, so don't tell the server they left
          this.close();
          return this.client.notify("You're in this call somewhere else now.");
        case DisconnectReason.ROOM_DELETED:
        case DisconnectReason.PARTICIPANT_REMOVED:
          return this.close();
        default:
          this.hangUp();
          this.client.notify("The connection to the call was lost.");
      }
    });
  }
}

/** A phone that goes to sleep can cut off its microphone. */
function keepAwake(): () => void {
  let lock: WakeLockSentinel | null = null;
  let isDone = false;
  const ask = async () => {
    if (document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
    lock = await navigator.wakeLock.request("screen").catch(() => null);
    if (isDone) void lock?.release();
  };
  void ask();
  document.addEventListener("visibilitychange", ask); // the browser drops it when hidden
  return () => {
    isDone = true;
    document.removeEventListener("visibilitychange", ask);
    void lock?.release();
  };
}

/** Rings until it's stopped: loudly when someone calls, softly while waiting for an answer. */
export function ring(kind: "incoming" | "waiting"): () => void {
  const audio = new AudioContext();
  const [notes, every, volume] = kind === "incoming" ? [[660, 880, 660, 880], 2200, 0.25] : [[440], 3500, 0.06];
  const play = () => {
    notes.forEach((frequency, i) => {
      const [tone, gain] = [audio.createOscillator(), audio.createGain()];
      const from = audio.currentTime + i * 0.22;
      const length = kind === "incoming" ? 0.2 : 1;
      tone.frequency.value = frequency;
      gain.gain.setValueAtTime(0, from);
      gain.gain.linearRampToValueAtTime(volume, from + 0.02);
      gain.gain.setValueAtTime(volume, from + length - 0.05);
      gain.gain.linearRampToValueAtTime(0, from + length);
      tone.connect(gain).connect(audio.destination);
      tone.start(from);
      tone.stop(from + length);
    });
    if (kind === "incoming") navigator.vibrate?.([400, 200, 400]);
  };
  play();
  const timer = setInterval(play, every);
  return () => {
    clearInterval(timer);
    navigator.vibrate?.(0);
    void audio.close();
  };
}
