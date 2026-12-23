/**
 * ffmpeg and a speech model, for files from people we may not know. A video player's code meets
 * hostile files badly, so it runs in a container that sees that one file, has
 * no network, and is gone afterwards. The image is deploy/media.
 */
import { execFile } from "node:child_process";
import { dirname, basename } from "node:path";
import { promisify } from "node:util";
import { Probe } from "./rules";

export interface MediaTools {
  probe(path: string): Promise<Probe>;
  convert(path: string, to: string, args: readonly string[]): Promise<void>;
  /** What the speech model heard, as it wrote it. */
  transcribe(path: string): Promise<string>;
}

const run = promisify(execFile);
const PROBE_S = 60;
const CONVERT_S = 30 * 60;
const TRANSCRIBE_S = 60 * 60;

export function dockerMedia(image: string): MediaTools {
  const sealed = async (seconds: number, mounts: readonly string[], command: readonly string[]): Promise<string> => {
    const { stdout } = await run(
      "docker",
      [
        ...["run", "--rm", "--init", "--network", "none", "--read-only", "--tmpfs", "/tmp"],
        ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", `${process.getuid!()}:${process.getgid!()}`],
        // Last in line for the processor, so Kaisha stays quick meanwhile.
        ...["--memory", "3g", "--memory-swap", "3g", "--pids-limit", "256", "--cpus", "4", "--cpu-shares", "128"],
        ...mounts.flatMap((m) => ["--mount", m]),
        ...[image, "timeout", String(seconds), ...command],
      ],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    return stdout;
  };
  const input = (path: string) => `type=bind,src=${path},dst=/in,readonly`;

  return {
    probe: async (path) =>
      Probe.parse(JSON.parse(await sealed(PROBE_S, [input(path)], ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "/in"]))),
    convert: async (path, to, args) => {
      const mounts = [input(path), `type=bind,src=${dirname(to)},dst=/out`];
      await sealed(CONVERT_S, mounts, ["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", "/in", ...args, `/out/${basename(to)}`]);
    },
    transcribe: (path) => {
      const listen = "ffmpeg -v error -nostdin -i /in -map 0:a:0 -ar 16000 -ac 1 -f wav /tmp/a.wav";
      const write = "whisper-cli -m /model.bin -f /tmp/a.wav -l en -t 4 --no-prints --no-timestamps --suppress-nst";
      return sealed(TRANSCRIBE_S, [input(path)], ["sh", "-c", `${listen} && ${write}`]);
    },
  };
}
