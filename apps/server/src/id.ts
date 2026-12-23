import { randomBytes } from "node:crypto";

let last = 0;

/**
 * Time-sortable id: base36 millisecond timestamp + random suffix.
 * The timestamp is forced to be strictly increasing within this process,
 * so ids sort in creation order even when created in the same millisecond.
 */
export function newId(now: number = Date.now()): string {
  const t = Math.max(now, last + 1);
  last = t;
  return t.toString(36).padStart(9, "0") + randomBytes(6).toString("hex");
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}
