/** Asks Claude, through the Claude Code already signed in on this machine, with every tool and customization off. */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Decision } from "./prompt";
import type { Think } from "./work";

const TIMEOUT_MS = 180_000;
const Output = z.object({ is_error: z.boolean(), structured_output: z.unknown().optional(), total_cost_usd: z.number().optional(), result: z.string().optional() });

export function claudeCode(model: string): Think {
  const emptyDir = mkdtempSync(join(tmpdir(), "kaisha-agent-"));
  const { $schema: _, ...schema } = z.toJSONSchema(Decision);
  return ({ system, prompt }) =>
    new Promise((resolve, reject) => {
      const args = ["-p", "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--model", model];
      const child = spawn("claude", [...args, "--output-format", "json", "--json-schema", JSON.stringify(schema), "--system-prompt", system], {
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
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", reject);
      child.stdin.on("error", () => {}); // it exited early; "close" says why
      child.on("close", (code) => {
        try {
          const output = Output.parse(JSON.parse(out));
          if (output.is_error) throw new Error(output.result ?? "unknown error");
          console.log(`Thought it through (about $${(output.total_cost_usd ?? 0).toFixed(3)} at list price)`);
          resolve(Decision.parse(output.structured_output));
        } catch (e) {
          reject(new Error(`Claude failed (exit ${code}): ${(e as Error).message.slice(0, 300)} ${err.slice(0, 300)}`));
        }
      });
      child.stdin.end(prompt);
    });
}
