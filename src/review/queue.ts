import type { Config } from "../config.ts";
import { gradedTrials, splitContext, type Wanted, wantedVerdict } from "../grade.ts";
import { isPerson, itemKey, type PersonCheck, personAnswers, pickSlot } from "../person.ts";
import { discardedTrials } from "../plan.ts";
import {
  type Hash,
  hashText,
  RECORD_VERSION,
  type VerdictRecord,
  type VerdictValue,
} from "../records.ts";
import type { Store } from "../store.ts";

/** One output a person is shown: its stored key and its text. */
export interface Shown {
  readonly output: Hash;
  readonly text: string;
}

/** One thing a person answers: an output of a stage, or for a pick, the outputs of a slot. */
export interface QueueItem {
  /** Short and derived from the check, the outputs and the key: it names no variant. */
  readonly id: string;
  readonly item: Hash;
  readonly check: PersonCheck;
  /** The verdict this item's answers are stored as, without its outputs, value and grader. */
  readonly base: Omit<VerdictRecord, "outputs" | "value" | "grader" | "note">;
  /** The outputs, sorted by key. A pick shows them in a shuffled order of its own. */
  readonly outputs: readonly Shown[];
  readonly key: string | null;
}

function textOf(store: Store, output: Hash): string | undefined {
  const stored = store.get("output", output);
  return stored === undefined
    ? undefined
    : store.readContent(stored.record.content)?.toString("utf8");
}

/**
 * Every item of the config's person checks over the finished trials. Two trials with the same
 * output, from one variant or two, are one item, and its answer counts for both, as a code
 * check's verdict does. A pick check has one item per case and trial number whose shown
 * variants all have a finished trial; a slot where they all wrote the same output is not an
 * item, since it is the same without asking. Items are sorted by id, so the order depends on
 * nothing but the seed. Trials that did not write a single check's stage are returned apart.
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
  const graded = gradedTrials(config, store.list("trial"), discardedTrials(store));
  for (const check of checks) {
    if (check.test.answer === "pick") {
      const variants = check.test.variants ?? [];
      const slots = new Map<string, Map<string, (typeof graded)[number]>>();
      for (const entry of graded) {
        const slot = `${entry.case.key} ${entry.trial.record.n}`;
        const found = slots.get(slot) ?? new Map();
        found.set(entry.variant, entry);
        slots.set(slot, found);
      }
      for (const found of slots.values()) {
        const entries = variants.map((name) => found.get(name));
        const first = entries[0];
        if (first === undefined || entries.some((entry) => entry === undefined)) {
          continue;
        }
        // A case without the check's stage has nothing to show: the check does not apply.
        if (!first.case.stages.includes(check.stage)) {
          continue;
        }
        const outputs = entries.map(
          (entry) =>
            entry?.trial.record.stages.find((stage) => stage.name === check.stage)?.output ?? null,
        );
        const context = splitContext(
          first.case.record.split,
          check.test.key ? first.case.record.key : null,
        );
        const slot = pickSlot(check, outputs, context);
        if (slot.identical || slot.distinct.length < 2 || byItem.has(slot.item)) {
          continue;
        }
        const shown = slot.distinct.map((output) => ({ output, text: textOf(store, output) }));
        if (shown.some((entry) => entry.text === undefined)) {
          continue;
        }
        byItem.set(slot.item, {
          id: slot.item.slice(0, 16),
          item: slot.item,
          check,
          base: {
            v: RECORD_VERSION,
            kind: "verdict",
            case: first.case.key,
            check: check.key,
            context,
          },
          outputs: shown as Shown[],
          key: check.test.key ? first.case.expected : null,
        });
      }
      continue;
    }
    for (const { trial, case: testCase } of graded) {
      if (!testCase.stages.includes(check.stage)) {
        continue;
      }
      const wanted = wantedVerdict(check, trial, testCase);
      const item = itemKey(wanted.verdict);
      if (wanted.output === null) {
        noOutput.set(item, wanted);
        continue;
      }
      if (byItem.has(item)) {
        continue;
      }
      const text = textOf(store, wanted.output);
      if (text === undefined) {
        continue;
      }
      byItem.set(item, {
        id: item.slice(0, 16),
        item,
        check,
        base: {
          v: RECORD_VERSION,
          kind: "verdict",
          case: testCase.key,
          check: wanted.verdict.check,
          context: wanted.verdict.context,
        },
        outputs: [{ output: wanted.output, text }],
        key: check.test.key ? testCase.expected : null,
      });
    }
  }
  const items = [...byItem.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { items, noOutput: [...noOutput.values()] };
}

/**
 * The order a pick's outputs are shown in: a shuffle seeded by the session's seed and the
 * item, so the same seed shows each pick the same way. The order is stored with the answer.
 */
export function pickOrder(item: QueueItem, seed: number): Shown[] {
  return shuffled(item.outputs, Number.parseInt(hashText(`${seed} ${item.item}`).slice(0, 8), 16));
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
export function answerValue(answer: unknown, check: PersonCheck, shown = 1): VerdictValue | string {
  if (answer === "skip") {
    return { type: "unknown", reason: "the reviewer could not say" };
  }
  if (check.test.answer === "pick") {
    if (answer === "same") {
      return { type: "same" };
    }
    return typeof answer === "number" && Number.isInteger(answer) && answer >= 0 && answer < shown
      ? { type: "pick", index: answer }
      : "answer must be the index of an output shown, same or skip";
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
