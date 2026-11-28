import type { Check, PersonTest } from "./config.ts";
import {
  type GraderRecord,
  type Hash,
  hashJson,
  RECORD_VERSION,
  type VerdictRecord,
} from "./records.ts";
import type { Store } from "./store.ts";

export interface PersonCheck extends Check {
  readonly test: PersonTest;
}

export function isPerson(check: Check): check is PersonCheck {
  return check.test.type === "person";
}

/**
 * The grader of one reviewer's answers to a person check: the check's own grader identity,
 * with the reviewer's name. Two reviewers are two graders; both are read as "a person".
 */
export function reviewerGrader(check: PersonCheck, reviewer: string): GraderRecord {
  return {
    v: RECORD_VERSION,
    kind: "grader",
    by: "person",
    identity: { ...(check.grader.identity as Record<string, never>), reviewer },
  };
}

/** What a person answers, apart from who answers and when: the check, the outputs, the context. */
export function itemKey(verdict: Pick<VerdictRecord, "check" | "outputs" | "context">): Hash {
  return hashJson({
    check: verdict.check,
    outputs: [...verdict.outputs],
    context: verdict.context,
  });
}

/**
 * The answer that counts for each item of a person check: from any reviewer, the highest
 * revision, and of equal revisions the one stored last. A correction is a new verdict with the
 * next revision, so the store stays append-only and every earlier answer is kept.
 */
export function personAnswers(store: Store | null, check: Check): Map<Hash, VerdictRecord> {
  const answers = new Map<Hash, { record: VerdictRecord; revision: number; seq: number }>();
  if (store === null) {
    return new Map();
  }
  const people = new Set(
    store
      .list("grader")
      .filter((entry) => entry.record.by === "person")
      .map((entry) => entry.key),
  );
  for (const entry of store.list("verdict")) {
    const record = entry.record;
    if (record.check !== check.key || !people.has(record.grader)) {
      continue;
    }
    const key = itemKey(record);
    const revision = record.revision ?? 1;
    const held = answers.get(key);
    if (
      held === undefined ||
      revision > held.revision ||
      (revision === held.revision && entry.seq > held.seq)
    ) {
      answers.set(key, { record, revision, seq: entry.seq });
    }
  }
  return new Map([...answers].map(([key, held]) => [key, held.record]));
}

/** The highest revision stored for an item, or 0 when no one has answered it. */
export function lastRevision(answers: ReadonlyMap<Hash, VerdictRecord>, key: Hash): number {
  const found = answers.get(key);
  return found === undefined ? 0 : (found.revision ?? 1);
}

/** A scale score as a share from 0 to 1: (score - min) / (max - min). */
export function scaleShare(
  score: number,
  scale: { readonly min: number; readonly max: number },
): number {
  return (score - scale.min) / (scale.max - scale.min);
}
