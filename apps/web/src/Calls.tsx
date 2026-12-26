/** Calling: the button in a conversation, who's in its call, someone ringing, and the bar for the call you're in. */
import { channelTitle, selectCall, selectCanCall, selectRinging, type KaishaClient, type State } from "@kaisha/client";
import type { Channel } from "@kaisha/protocol";
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { installedVersion } from "./android";
import { channelUrl } from "./route";
import { useSelector } from "./useSelector";
import { canShare, ring, type Picture, type Talk, type Voice } from "./voice";

const VoiceContext = createContext<Voice | null>(null);
export const VoiceProvider = VoiceContext.Provider;
const useVoice = (): Voice => useContext(VoiceContext)!;

function useTalk(): Talk | null {
  const voice = useVoice();
  return useSyncExternalStore(voice.subscribe, voice.getTalk);
}

const nameOf = (s: State, id: string): string => s.users[id]?.name ?? "Someone";

const Phone = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden>
    <path d="M3 2h2.6l1.3 3.2-1.6 1.2a8.5 8.5 0 0 0 4.3 4.3l1.2-1.6L14 10.4V13a1 1 0 0 1-1 1A11 11 0 0 1 2 3a1 1 0 0 1 1-1z" />
  </svg>
);

/** Starts a call. Once there is one, `CallStrip` takes over. */
export function CallButton({ client, channel }: { client: KaishaClient; channel: Channel }) {
  const voice = useVoice();
  const isJoining = useTalk()?.channelId === channel.id;
  const isShown = useSelector(client, (s) => selectCanCall(s, channel) && !selectCall(s, channel.id));
  if (!isShown) return null;
  return (
    <button className="alert-switch" title="Start a voice call here" disabled={isJoining} onClick={() => void voice.join(channel.id)}>
      <Phone />
      Call
    </button>
  );
}

/** The call going on in the conversation on screen, for whoever isn't in it here. */
export function CallStrip({ client, channelId }: { client: KaishaClient; channelId: string }) {
  const voice = useVoice();
  const talk = useTalk();
  const call = useSelector(client, (s) => selectCall(s, channelId));
  const names = useSelector(client, (s) => (call?.present ?? []).map((id) => (id === s.me?.id ? "you, on another device" : nameOf(s, id))).join(", "));
  const isRinging = useSelector(client, (s) => call !== null && selectRinging(s)?.id === call.id);
  if (!call || isRinging || talk?.channelId === channelId) return null;
  return (
    <div className="call-strip">
      <Phone />
      <span className="grow">On a call{names && `: ${names}`}</span>
      <button className="primary" onClick={() => void voice.join(channelId)}>
        Join
      </button>
    </div>
  );
}

/** How many are talking there, for the sidebar. */
export function CallCount({ client, channelId }: { client: KaishaClient; channelId: string }) {
  const count = useSelector(client, (s) => selectCall(s, channelId)?.present.length ?? 0);
  if (!count) return null;
  return (
    <span className="call-count" title="On a call">
      <Phone /> {count}
    </span>
  );
}

const clock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const [h, m, rest] = [Math.floor(s / 3600), Math.floor(s / 60) % 60, String(s % 60).padStart(2, "0")];
  return h ? `${h}:${String(m).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
};

function Clock({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time>{clock(now - since)}</time>;
}

/** The call this window is in, on every page. */
export function CallBar({ client }: { client: KaishaClient }) {
  const voice = useVoice();
  const talk = useTalk();
  const channel = useSelector(client, (s) => (talk ? (s.channels[talk.channelId] ?? null) : null));
  const title = useSelector(client, (s) => (channel ? channelTitle(s, channel) : ""));
  const users = useSelector(client, (s) => s.users);
  const call = useSelector(client, (s) => (talk ? selectCall(s, talk.channelId) : null));
  const isDirect = !!channel?.members;
  const isWaiting = isDirect && talk?.phase === "on" && !talk.talkers.length && (call?.joined.length ?? 0) < 2;
  useEffect(() => (isWaiting ? ring("waiting") : undefined), [isWaiting]);
  if (!talk) return null;
  const status = talk.phase === "joining" ? "Connecting…" : talk.phase === "reconnecting" ? "Reconnecting…" : isWaiting ? "Ringing…" : null;
  return (
    <div className="call-bar" role="region" aria-label="Your call">
      <a href={channelUrl(talk.channelId)}>{title}</a>
      {status ? <span className="muted" role="status">{status}</span> : call && <Clock since={call.startedAt} />}
      <span className="talkers">
        {isDirect
          ? talk.talkers.some((t) => t.isMuted) && <span className="muted">(muted)</span>
          : talk.talkers.map((t) => (
              <span key={t.id} className={`talker ${t.isSpeaking ? "speaking" : ""}`}>
                {users[t.id]?.name ?? "Someone"}
                {t.isMuted && <span className="muted"> (muted)</span>}
              </span>
            ))}
      </span>
      {!talk.canHear && (
        <button className="share on" onClick={() => voice.startSound()}>
          Turn on sound
        </button>
      )}
      <Switch label={talk.isMuted ? "Unmute" : "Mute"} isOn={!talk.isMuted} onClick={() => voice.setMuted(!talk.isMuted)}>
        <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" />
        <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
      </Switch>
      <Switch label={talk.isCameraOn ? "Turn camera off" : "Turn camera on"} isOn={talk.isCameraOn} disabled={talk.phase !== "on"} onClick={() => void voice.setCamera(!talk.isCameraOn)}>
        <rect x="1.5" y="4" width="9" height="8" rx="1.5" />
        <path d="M10.5 7.2l4-2.2v6l-4-2.2" />
      </Switch>
      {canShare() && (
        <button className={`share ${talk.isSharing ? "on" : ""}`} disabled={talk.phase !== "on"} onClick={() => void voice.setSharing(!talk.isSharing)}>
          {talk.isSharing ? "Stop sharing" : "Share screen"}
        </button>
      )}
      <button className="hang-up" onClick={() => voice.hangUp()}>
        {isDirect ? "Hang up" : "Leave"}
      </button>
    </div>
  );
}

/** Crossed out while it's off. */
function Switch({ label, isOn, disabled, onClick, children }: { label: string; isOn: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className={`switch ${isOn ? "" : "off"}`} aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {children}
        {!isOn && <path d="M2 1.5l12 13" />}
      </svg>
    </button>
  );
}

/** Cameras and screens, on every page. It can take over the window, which phones and shared screens need. */
export function CallStage({ client }: { client: KaishaClient }) {
  const pictures = useTalk()?.pictures ?? [];
  const users = useSelector(client, (s) => s.users);
  const [isLarge, setIsLarge] = useState(false);
  if (!pictures.length) return null;
  const hasScreen = pictures[0]!.kind === "screen";
  return (
    <div className={`call-stage ${isLarge ? "large" : ""} ${hasScreen ? "with-screen" : ""}`}>
      {pictures.map((p) => (
        <Tile key={p.key} picture={p} name={p.isMine ? "You" : (users[p.userId]?.name ?? "Someone")} />
      ))}
      <button className="resize" onClick={() => setIsLarge(!isLarge)}>
        {isLarge ? "Smaller" : "Bigger"}
      </button>
    </div>
  );
}

function Tile({ picture: { track, kind, isMine }, name }: { picture: Picture; name: string }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = video.current!;
    track.attach(el);
    return () => void track.detach(el);
  }, [track]);
  return (
    <figure className={`tile ${kind} ${isMine && kind === "camera" ? "mirrored" : ""}`}>
      <video ref={video} autoPlay playsInline muted />
      <figcaption>{kind === "screen" ? (isMine ? "Your screen" : `${name}'s screen`) : name}</figcaption>
    </figure>
  );
}

const onVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};

/** Someone calling the user directly. */
export function Ringing({ client, answering }: { client: KaishaClient; answering: string | null }) {
  const voice = useVoice();
  const talk = useTalk();
  const [handled, setHandled] = useState<string | null>(null);
  const call = useSelector(client, selectRinging);
  const who = useSelector(client, (s) => (call ? nameOf(s, call.startedBy) : ""));
  const isRinging = call !== null && call.id !== handled && call.channelId !== talk?.channelId;
  // In the background of the Android app, the phone itself does the ringing.
  const isAudible = useSyncExternalStore(onVisibility, () => !document.hidden || !installedVersion());
  useEffect(() => (isRinging && isAudible && !answering ? ring("incoming") : undefined), [isRinging, isAudible, answering]);
  // Only a call that's ringing: a link to this address must not turn on anyone's microphone.
  const isAnswered = isRinging && answering === call.channelId;
  const isLoaded = useSelector(client, (s) => s.status === "online");
  useEffect(() => {
    if (!answering || !isLoaded) return;
    if (isAnswered) void voice.join(answering);
    location.replace(channelUrl(answering));
  }, [answering, isAnswered, isLoaded, voice]);
  if (!isRinging || isAnswered) return null;
  const answer = () => {
    location.hash = channelUrl(call.channelId);
    void voice.join(call.channelId);
  };
  const decline = () => {
    setHandled(call.id);
    client.leaveCall(call.id).catch((err: Error) => client.notify(err.message));
  };
  return (
    <div className="ringing" role="alertdialog" aria-label={`${who} is calling`}>
      <Phone />
      <span className="grow">
        <b>{who}</b> is calling
      </span>
      <button onClick={decline}>Decline</button>
      <button className="primary" onClick={answer}>
        {talk ? "Hang up and answer" : "Answer"}
      </button>
    </div>
  );
}
