import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Check } from "./config.ts";
import { type Hash, hashJson } from "./records.ts";
import type { Store } from "./store.ts";

function markFile(store: Store, split: string, check: Check): string {
  const id = hashJson({ split, check: check.key, grader: check.graderKey });
  return join(store.directory, `second-judge-limit-${id}.json`);
}

// A limit belongs only to the verdicts that were waiting on that judge. Different
// reports and compare runs can share a store without sharing those pending items.
export function pendingLimits(store: Store, split: string, check: Check): Map<Hash, string> {
  try {
    return new Map(JSON.parse(readFileSync(markFile(store, split, check), "utf8")));
  } catch {
    return new Map();
  }
}

export function updatePendingLimits(
  store: Store,
  split: string,
  check: Check,
  queued: readonly Hash[],
  message?: string,
): void {
  const file = markFile(store, split, check);
  if (message === undefined && !existsSync(file)) return;
  const pending = pendingLimits(store, split, check);
  if (message !== undefined) for (const key of queued) pending.set(key, message);
  for (const key of pending.keys()) if (store.has("verdict", key)) pending.delete(key);
  if (!pending.size) {
    rmSync(file, { force: true });
    return;
  }
  const part = `${file}.${randomUUID()}.part`;
  writeFileSync(part, JSON.stringify([...pending]), { flag: "wx" });
  renameSync(part, file);
}
