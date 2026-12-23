/** Keeps an agent on duty: waits until something needs it, handles that, and waits again. */
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { InboxItem } from "@kaisha/protocol";
import { createApi } from "./api";
import { claudeCode } from "./think";
import { giveUp, handle } from "./work";

const MAX_ATTEMPTS = 3;
const HOUR = 60 * 60_000;

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}
const base = need("KAISHA_URL").replace(/\/+$/, "");
const api = createApi((path, init) => fetch(base + path, init), readFileSync(need("KAISHA_AGENT_KEY_FILE"), "utf8").trim());
const think = claudeCode(process.env.KAISHA_AGENT_MODEL ?? "sonnet");
const maxPerHour = Number(process.env.KAISHA_AGENT_MAX_PER_HOUR ?? 30);
/** Read each time, so editing it takes effect at once. */
const knowledge = () => (process.env.KAISHA_AGENT_KNOWLEDGE ? readFileSync(process.env.KAISHA_AGENT_KNOWLEDGE, "utf8") : "");

const attempts = new Map<string, number>();
let recent: readonly number[] = [];

async function takeTurn(item: InboxItem): Promise<void> {
  const key = `${item.id}:${item.at}`;
  recent = recent.filter((at) => at > Date.now() - HOUR);
  if (recent.length >= maxPerHour) {
    console.warn(`${maxPerHour} turns in the last hour. Waiting.`);
    return sleep(60_000);
  }
  recent = [...recent, Date.now()];
  console.log(`Handling ${item.cause.kind} ${key}`);
  try {
    await handle({ api, think, knowledge: knowledge() }, item);
    attempts.delete(key);
  } catch (err) {
    const n = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, n);
    console.error(`Attempt ${n} failed:`, (err as Error).message);
    if (n < MAX_ATTEMPTS) return sleep(20_000 * n);
    await giveUp({ api }, item);
    attempts.delete(key);
  }
}

console.log(`On duty at ${base}`);
for (let failures = 0; ; ) {
  try {
    const { items } = await api.inbox(50);
    failures = 0;
    const oldest = items.filter((i) => i.state === "unread").at(-1);
    if (oldest) await takeTurn(oldest);
  } catch (err) {
    failures++;
    console.error("Kaisha can't be reached:", (err as Error).message);
    await sleep(Math.min(60_000, 2000 * 2 ** failures));
  }
}
