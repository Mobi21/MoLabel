import type { Config } from "../config.ts";
import { gradedTrials, type Wanted, wantedVerdict } from "../grade.ts";
import { isPerson, itemKey, type PersonCheck, personAnswers } from "../person.ts";
import { discardedTrials } from "../plan.ts";
import type { Hash, VerdictRecord, VerdictValue } from "../records.ts";
import type { Store } from "../store.ts";

/** One thing a person answers: an output of a stage, for one person check. */
export interface QueueItem {
  /** Short and derived from the check, the output and the key: it names no variant. */
  readonly id: string;
  readonly item: Hash;
  readonly check: PersonCheck;
  readonly wanted: Wanted;
  readonly output: string;
  readonly key: string | null;
}

/**
 * Every item of the config's person checks over the finished trials. Two trials with the same
 * output, from one variant or two, are one item, and its answer counts for both, as a code
 * check's verdict does. Items are sorted by id, so the order depends on nothing but the seed.
 * Trials that did not write the check's stage are returned apart: there is nothing to show.
 */
export function buildQueue(
  config: Config,
  store: Store,
): { items: QueueItem[]; noOutput: Wanted[] } {
  const checks = config.checks.filter(isPerson);
  if (checks.length === 0 || config.people === "none") {
    return { items: [], noOutput: [] };
  }
  const byItem = new Map<Hash, QueueItem>();
  const noOutput = new Map<Hash, Wanted>();
  for (const { trial, case: testCase } of gradedTrials(
    config,
    store.list("trial"),
    discardedTrials(store),
  )) {
    for (const check of checks) {
      const wanted = wantedVerdict(check, trial, testCase);
      const item = itemKey(wanted.verdict);
      if (wanted.output === null) {
        noOutput.set(item, wanted);
        continue;
      }
      if (byItem.has(item)) {
        continue;
      }
      const stored = store.get("output", wanted.output);
      const content = stored === undefined ? undefined : store.readContent(stored.record.content);
      if (content === undefined) {
        continue;
      }
      byItem.set(item, {
        id: item.slice(0, 16),
        item,
        check,
        wanted,
        output: content.toString("utf8"),
        key: check.test.key ? testCase.expected : null,
      });
    }
  }
  const items = [...byItem.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { items, noOutput: [...noOutput.values()] };
}

/** A small seeded generator (mulberry32), so a stored seed replays the same order. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The items in the order a seed gives: a Fisher-Yates shuffle, which mixes the variants. */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  const next = random(seed);
  const order = [...items];
  for (let index = order.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1));
    [order[index], order[other]] = [order[other] as T, order[index] as T];
  }
  return order;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Hides each word, in any case, behind a run of the same length, so text keeps its shape. */
export function masked(text: string, words: readonly string[]): string {
  let shown = text;
  for (const word of [...words].sort((a, b) => b.length - a.length)) {
    shown = shown.replace(new RegExp(escapeRegExp(word), "gi"), (found) =>
      "█".repeat(found.length),
    );
  }
  return shown;
}

/** The answers that count now, for each item of the queue's checks. */
export function currentAnswers(config: Config, store: Store): Map<Hash, VerdictRecord> {
  const answers = new Map<Hash, VerdictRecord>();
  for (const check of config.checks.filter(isPerson)) {
    for (const [item, verdict] of personAnswers(store, check)) {
      answers.set(item, verdict);
    }
  }
  return answers;
}

/** What a page answer means as a verdict value. */
export function answerValue(answer: unknown, check: PersonCheck): VerdictValue | string {
  if (answer === "skip") {
    return { type: "unknown", reason: "the reviewer could not say" };
  }
  if (check.test.scale === null) {
    return answer === "yes" || answer === "no"
      ? { type: answer }
      : "answer must be yes, no or skip";
  }
  const { min, max } = check.test.scale;
  return typeof answer === "number" && Number.isInteger(answer) && answer >= min && answer <= max
    ? { type: "score", score: answer }
    : `answer must be a whole number from ${min} to ${max}, or skip`;
}
