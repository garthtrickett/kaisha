/** Asks Claude, through the Claude Code already signed in on this machine, with every tool and customization off. */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Task } from "./prompt";
import type { Think } from "./work";

const TIMEOUT_MS = 180_000;
const Output = z.object({ type: z.literal("result"), is_error: z.boolean(), structured_output: z.unknown().optional(), total_cost_usd: z.number().optional(), result: z.string().optional() });

/** The one message it gets: the pictures, each under its id, and then the words. */
function messageOf({ prompt, pictures }: Pick<Task<unknown>, "prompt" | "pictures">): string {
  const shown = pictures.flatMap(({ fileId, data }) => [
    { type: "text", text: `File ${fileId}:` },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data } },
  ]);
  return JSON.stringify({ type: "user", message: { role: "user", content: [...shown, { type: "text", text: prompt }] } });
}

export function claudeCode(model: string): Think {
  const emptyDir = mkdtempSync(join(tmpdir(), "kaisha-agent-"));
  return ({ system, answer, ...message }) =>
    new Promise((resolve, reject) => {
      const { $schema: _, ...schema } = z.toJSONSchema(answer);
      const args = ["-p", "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--model", model];
      const format = ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]; // the only one that takes pictures
      const child = spawn("claude", [...args, ...format, "--json-schema", JSON.stringify(schema), "--system-prompt", system], {
        cwd: emptyDir,
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        // Kaisha's key stays out of reach.
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN, // from `claude setup-token`; an ordinary sign-in runs out
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        },
      });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      child.on("error", reject);
      child.stdin.on("error", () => {}); // it exited early; "close" says why
      child.on("close", (code) => {
        try {
          const said = out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type?: string });
          const output = Output.parse(said.find((s) => s.type === "result"));
          if (output.is_error) throw new Error(output.result ?? "unknown error");
          console.log(`Thought it through (about $${(output.total_cost_usd ?? 0).toFixed(3)} at list price)`);
          resolve(answer.parse(output.structured_output));
        } catch (e) {
          reject(new Error(`Claude failed (exit ${code}): ${(e as Error).message.slice(0, 300)} ${err.slice(0, 300)}`));
        }
      });
      child.stdin.end(`${messageOf(message)}\n`);
    });
}
