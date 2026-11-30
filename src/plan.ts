import type { Case, Config, Variant } from "./config.ts";
import {
  evaluationHash,
  type Hash,
  hashJson,
  type Json,
  keyOf,
  type PlanRecord,
  type PlanSlot,
  RECORD_VERSION,
  type TrialRecord,
} from "./records.ts";
import type { Store } from "./store.ts";

/** A trial whose attempts all failed is tried at most this many times in all. */
export const MAX_ATTEMPTS = 3;

/** One variant working one case once, at the attempt number it will be stored under. */
export interface Task {
  readonly variant: Variant;
  readonly case: Case;
  readonly n: number;
  readonly attempt: number;
}

export interface TrialCounts {
  /** Variants times included cases times repeats. */
  readonly total: number;
  /** Has a complete or partial attempt. */
  readonly done: number;
  /** Never attempted, or every attempt discarded. */
  readonly toRun: number;
  /** Latest attempt failed, and attempts remain. */
  readonly toRetry: number;
  /** Failed MAX_ATTEMPTS times. Not run again. */
  readonly exhausted: number;
}

export interface Plan {
  readonly record: PlanRecord;
  readonly key: Hash;
  readonly evaluation: Hash;
  readonly variants: readonly Variant[];
  readonly cases: readonly Case[];
  /** Held-out cases left out because the run was not asked to include them. */
  readonly heldOutLeftOut: number;
  readonly trials: TrialCounts;
  readonly tasks: readonly Task[];
}

export function trialSlot(variant: Hash, testCase: Hash, n: number): string {
  return `${variant} ${testCase} ${n}`;
}

/** Keys of the trials a discard record sets aside. They never count. */
export function discardedTrials(store: Store | null): Set<Hash> {
  return new Set((store?.list("discard") ?? []).map((entry) => entry.record.trial));
}

/**
 * The latest attempt of each (variant, case, repeat) that is complete or partial and not
 * discarded, under the given evaluation hash. There is at most one: such an attempt is never
 * retried. These are the trials that are graded and reported.
 */
export function finishedTrials<T extends { readonly key: Hash; readonly record: TrialRecord }>(
  stored: readonly T[],
  evaluation: Hash,
  discarded: ReadonlySet<Hash>,
): Map<string, T> {
  const found = new Map<string, T>();
  for (const entry of stored) {
    const trial = entry.record;
    if (trial.evaluation === evaluation && trial.status !== "failed" && !discarded.has(entry.key)) {
      found.set(trialSlot(trial.variant, trial.case, trial.n), entry);
    }
  }
  return found;
}

/**
 * What a run must do, from the config and the trials already stored. A slot with a complete
 * or partial attempt is done. A slot whose attempts all failed is retried with the next
 * attempt number until MAX_ATTEMPTS have failed. A discarded attempt neither finishes its
 * slot nor counts as failed, but the slot's next attempt still takes the next number, so the
 * rerun is a new record. Trials stored under other evaluation settings do not count.
 */
export function makePlan(
  config: Config,
  stored: readonly TrialRecord[],
  options: { readonly heldOut: boolean; readonly discarded: ReadonlySet<Hash> },
): Plan {
  const evaluation = evaluationHash(config.evaluation);
  const cases = config.cases.filter((entry) => options.heldOut || !entry.record.heldOut);

  const attempts = new Map<string, { latest: number; finished: boolean; failed: number }>();
  for (const trial of stored) {
    if (trial.evaluation !== evaluation) {
      continue;
    }
    const key = trialSlot(trial.variant, trial.case, trial.n);
    const seen = attempts.get(key) ?? { latest: 0, finished: false, failed: 0 };
    const counts = options.discarded.size === 0 || !options.discarded.has(keyOf(trial));
    attempts.set(key, {
      latest: Math.max(seen.latest, trial.attempt),
      finished: seen.finished || (counts && trial.status !== "failed"),
      failed: seen.failed + (counts && trial.status === "failed" ? 1 : 0),
    });
  }

  const slots: PlanSlot[] = [];
  const tasks: Task[] = [];
  let done = 0;
  let toRetry = 0;
  let exhausted = 0;
  for (const entry of cases) {
    for (let n = 1; n <= config.trials; n += 1) {
      const family = entry.record.family;
      if (config.checks.length === 0) {
        for (const stage of entry.stages) {
          slots.push({ family, case: entry.key, n, stage, check: null });
        }
      }
      for (const check of config.checks) {
        slots.push({ family, case: entry.key, n, stage: check.stage, check: check.key });
      }
      for (const variant of config.variants) {
        const seen = attempts.get(trialSlot(variant.key, entry.key, n));
        if (seen === undefined) {
          tasks.push({ variant, case: entry, n, attempt: 1 });
        } else if (seen.finished) {
          done += 1;
        } else if (seen.failed >= MAX_ATTEMPTS) {
          exhausted += 1;
        } else {
          toRetry += seen.failed > 0 ? 1 : 0;
          tasks.push({ variant, case: entry, n, attempt: seen.latest + 1 });
        }
      }
    }
  }

  // Parts are not in a case's key, so their lists are named here: editing any part of any
  // planned case makes a new plan, and so new looks.
  const withParts = cases.filter((entry) => entry.parts.size > 0);
  const record: PlanRecord = {
    v: RECORD_VERSION,
    kind: "plan",
    evaluation: config.evaluation,
    variants: config.variants.map((variant) => variant.key),
    slots,
    ...(withParts.length === 0
      ? {}
      : {
          parts: hashJson(
            withParts.map(
              (entry) =>
                [
                  entry.key,
                  [...entry.parts]
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .map(([name, list]) => [name, list.map((part) => part.data)]),
                ] as Json,
            ),
          ),
        }),
  };
  const total = cases.length * config.trials * config.variants.length;
  return {
    record,
    key: keyOf(record),
    evaluation,
    variants: config.variants,
    cases,
    heldOutLeftOut: config.cases.length - cases.length,
    trials: { total, done, toRun: total - done - toRetry - exhausted, toRetry, exhausted },
    tasks,
  };
}
