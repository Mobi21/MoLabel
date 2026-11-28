import type { Case, Config, Variant } from "./config.ts";
import {
  evaluationHash,
  type Hash,
  keyOf,
  type PlanRecord,
  type PlanSlot,
  RECORD_VERSION,
  type TrialRecord,
} from "./records.ts";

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
  /** Never attempted. */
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

/**
 * The latest attempt of each (variant, case, repeat) that is complete or partial, under the
 * given evaluation hash. There is at most one: such an attempt is never retried. These are
 * the trials that are graded and reported.
 */
export function finishedTrials<T extends { readonly record: TrialRecord }>(
  stored: readonly T[],
  evaluation: Hash,
): Map<string, T> {
  const found = new Map<string, T>();
  for (const entry of stored) {
    const trial = entry.record;
    if (trial.evaluation === evaluation && trial.status !== "failed") {
      found.set(trialSlot(trial.variant, trial.case, trial.n), entry);
    }
  }
  return found;
}

/**
 * What a run must do, from the config and the trials already stored. A slot with a complete
 * or partial attempt is done. A slot whose attempts all failed is retried with the next
 * attempt number until MAX_ATTEMPTS. Trials stored under other evaluation settings do not
 * count.
 */
export function makePlan(
  config: Config,
  stored: readonly TrialRecord[],
  options: { readonly heldOut: boolean },
): Plan {
  const evaluation = evaluationHash(config.evaluation);
  const cases = config.cases.filter((entry) => options.heldOut || !entry.record.heldOut);

  const attempts = new Map<string, { latest: number; finished: boolean }>();
  for (const trial of stored) {
    if (trial.evaluation !== evaluation) {
      continue;
    }
    const key = trialSlot(trial.variant, trial.case, trial.n);
    const seen = attempts.get(key) ?? { latest: 0, finished: false };
    attempts.set(key, {
      latest: Math.max(seen.latest, trial.attempt),
      finished: seen.finished || trial.status !== "failed",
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
        for (const stage of config.stages) {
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
        } else if (seen.latest >= MAX_ATTEMPTS) {
          exhausted += 1;
        } else {
          toRetry += 1;
          tasks.push({ variant, case: entry, n, attempt: seen.latest + 1 });
        }
      }
    }
  }

  const record: PlanRecord = {
    v: RECORD_VERSION,
    kind: "plan",
    evaluation: config.evaluation,
    variants: config.variants.map((variant) => variant.key),
    slots,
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
