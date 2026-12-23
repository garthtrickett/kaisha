/** Pure decisions about uploaded files. */
import { z } from "zod";

/** The part of a file a player asks for, or null for all of it. Players skip ahead this way, and iPhones insist on it. */
export type Range = Readonly<{ start: number; end: number }>;

export function rangeOf(header: string | undefined, size: number): Range | null | "impossible" {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header ?? "") ?? [];
  if (first === undefined || last === undefined || (first === "" && last === "")) return null;
  const start = first === "" ? Math.max(0, size - Number(last)) : Number(first);
  const end = first === "" || last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return start > end || (first === "" && Number(last) === 0) ? "impossible" : { start, end };
}

/** What ffprobe says about a file. */
export const Probe = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string().optional(),
        codec_name: z.string().optional(),
        pix_fmt: z.string().optional(),
        disposition: z.object({ attached_pic: z.number().default(0) }).optional(),
      }),
    )
    .default([]),
  format: z.object({ duration: z.coerce.number().optional() }).default({}),
});
export type Probe = z.infer<typeof Probe>;

export type Conversion = Readonly<{ type: string; extension: string; args: readonly string[] }>;

const PLAYS_AS_IS: ReadonlySet<string> = new Set(["mp3", "flac", "pcm_s16le", "pcm_s24le"]);

/** Phones record in formats that only some browsers play. Everything ends up as MP4, without its location. */
export function conversionFor(probe: Probe): Conversion | "plays as is" | "unplayable" {
  const audio = probe.streams.find((s) => s.codec_type === "audio");
  const video = probe.streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic); // not an album cover
  const sound = audio?.codec_name === "aac" ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "128k"];
  const always = ["-map_metadata", "-1", "-movflags", "+faststart", "-f", "mp4"]; // starts playing before all of it is there
  if (video) {
    const plays = video.codec_name === "h264" && video.pix_fmt === "yuv420p";
    const size = "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p";
    const picture = plays ? ["-c:v", "copy"] : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-vf", size];
    return { type: "video/mp4", extension: "mp4", args: ["-map", "0:V:0", "-map", "0:a:0?", ...picture, ...sound, ...always] };
  }
  if (!audio) return "unplayable";
  if (PLAYS_AS_IS.has(audio.codec_name ?? "")) return "plays as is";
  return { type: "audio/mp4", extension: "m4a", args: ["-map", "0:a:0", ...sound, ...always] };
}

/** Writing out longer ones would take the server hours. */
const MAX_TRANSCRIBED_S = 20 * 60;

export const isWorthTranscribing = ({ streams, format }: Probe): boolean =>
  streams.some((s) => s.codec_type === "audio") && (format.duration ?? 0) <= MAX_TRANSCRIBED_S;

/** Lines of what was said, without descriptions like [BLANK_AUDIO] or (music). Null if that leaves nothing. */
export const cleanTranscript = (raw: string): string | null =>
  raw
    .replace(/\[[^\]]*\]|\([^)]*\)|♪/g, " ")
    .replace(/\s+/g, " ")
    .trim() || null;

export const renamed = (name: string, extension: string): string => `${name.replace(/\.[^.]{1,5}$/, "")}.${extension}`;
