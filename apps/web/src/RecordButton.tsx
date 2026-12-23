/** Records a voice note. It's handed over like any other file, to listen to before it's sent. */
import { useEffect, useRef, useState } from "react";

const MAX_S = 20 * 60; // longer ones don't get a transcript
const clock = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

type Recording = Readonly<{ keep: () => void; drop: () => void; startedAt: number }>;

export function RecordButton({ onDone, onProblem }: { onDone: (note: File) => void; onProblem: (message: string) => void }) {
  const [recording, setRecording] = useState<Recording | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [isAsking, setIsAsking] = useState(false);
  const current = useRef<Recording | null>(null);
  const isGone = useRef(false);

  useEffect(() => {
    isGone.current = false;
    return () => {
      isGone.current = true;
      current.current?.drop(); // the microphone never stays on by itself
    };
  }, []);
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      const s = Math.floor((Date.now() - recording.startedAt) / 1000);
      setSeconds(s);
      if (s >= MAX_S) recording.keep();
    }, 250);
    return () => clearInterval(timer);
  }, [recording]);

  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices) return null;

  const start = async () => {
    setIsAsking(true);
    try {
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(microphone, { audioBitsPerSecond: 64_000 });
      const parts: Blob[] = [];
      const end = (use: boolean) => () => {
        if (recorder.state === "inactive") return;
        recorder.onstop = () => {
          microphone.getTracks().forEach((t) => t.stop());
          const type = recorder.mimeType.split(";")[0] || "audio/webm";
          if (use && parts.length) onDone(new File(parts, "Voice note", { type }));
        };
        recorder.stop();
        current.current = null;
        if (!isGone.current) setRecording(null);
      };
      recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
      recorder.start(1000);
      const started: Recording = { keep: end(true), drop: end(false), startedAt: Date.now() };
      if (isGone.current) return started.drop();
      current.current = started;
      setSeconds(0);
      setRecording(started);
    } catch (err) {
      const isRefused = (err as Error).name === "NotAllowedError";
      onProblem(isRefused ? "Allow the microphone for this site in your browser to record a voice note." : "No microphone was found.");
    } finally {
      if (!isGone.current) setIsAsking(false);
    }
  };

  if (!recording) {
    return (
      <button type="button" className="icon" aria-label="Record a voice note" title="Record a voice note" disabled={isAsking} onClick={() => void start()}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
          <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" />
          <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
        </svg>
      </button>
    );
  }
  return (
    <span className="recording" role="group" aria-label="Recording">
      <span className="recording-time">{clock(seconds)}</span>
      <button type="button" className="link" onClick={recording.drop}>
        Cancel
      </button>
      <button type="button" className="stop" autoFocus onClick={recording.keep}>
        Done
      </button>
    </span>
  );
}
