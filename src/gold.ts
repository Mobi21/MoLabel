import type { Config } from "./config.ts";
import { gradedTrials, splitContext, wantedVerdict } from "./grade.ts";
import { itemKey, type PersonCheck, personAnswers, pickSlot } from "./person.ts";
import { discardedTrials } from "./plan.ts";
import { canonicalJson, type Hash, type Json, type VerdictValue } from "./records.ts";
import type { Store } from "./store.ts";

const LABELS = "ABCDEFGHI";

/** One settled item of a person check, as a gold file holds it. */
export interface GoldLine {
  /** yes or no for pass or fail, the score for a scale, A, B or "same" for a pick. */
  readonly answer: string | number;
  readonly split?: string;
  readonly check: string;
  /** The cases whose trials wrote this output, with each case's key where it has one. */
  readonly cases: readonly { readonly id: string; readonly key?: string }[];
  /** A single item: the output's content hash and text. */
  readonly content?: Hash;
  readonly output?: string;
  /** The key, only when the person check showed it, as a judge's known item expects. */
  readonly key?: string;
  /** A pick: the outputs in the order shown. */
  readonly outputs?: readonly { readonly content: Hash; readonly output: string }[];
  readonly verdict: VerdictValue;
  readonly reviewer: string;
  readonly note: string | null;
}

function answerOf(value: VerdictValue): string | number | null {
  switch (value.type) {
    case "yes":
    case "no":
      return value.type;
    case "score":
      return value.score;
    case "pick":
      return LABELS[value.index] ?? null;
    case "same":
      return "same";
    case "unknown":
    case "na":
      return null;
  }
}

/** The current split's case ids and keys for each reachable review item. */
export function personItemCases(config: Config, store: Store, check: PersonCheck) {
  const casesOf = new Map<Hash, Map<string, string | null>>();
  const graded = gradedTrials(config, store.list("trial"), discardedTrials(store));
  const note = (item: Hash, id: string, key: string | null) => {
    const found = casesOf.get(item) ?? new Map<string, string | null>();
    found.set(id, key);
    casesOf.set(item, found);
  };
  if (check.test.answer === "pick") {
    const slots = new Map<string, Map<string, (typeof graded)[number]>>();
    for (const entry of graded) {
      const slot = `${entry.case.key} ${entry.trial.record.n}`;
      const found = slots.get(slot) ?? new Map();
      found.set(entry.variant, entry);
      slots.set(slot, found);
    }
    for (const found of slots.values()) {
      const entries = (check.test.variants ?? []).map((name) => found.get(name));
      const first = entries[0];
      if (first === undefined || entries.some((entry) => entry === undefined)) {
        continue;
      }
      const outputs = entries.map(
        (entry) =>
          entry?.trial.record.stages.find((stage) => stage.name === check.stage)?.output ?? null,
      );
      const slot = pickSlot(
        check,
        outputs,
        splitContext(first.case.record.split, check.test.key ? first.case.record.key : null),
      );
      note(slot.item, first.case.record.id, first.case.expected);
    }
  } else {
    for (const { trial, case: testCase } of graded) {
      note(
        itemKey(wantedVerdict(check, trial, testCase).verdict),
        testCase.record.id,
        testCase.expected,
      );
    }
  }
  return casesOf;
}

/**
 * The settled answers of a person check: for each item, the answer that counts (the highest
 * revision, from any reviewer) when it is not "cannot say". One line per item, as canonical
 * JSON with sorted keys, sorted by the outputs' content and then the cases, so the same store
 * always gives the same bytes. Reads the store only.
 */
export function goldLines(config: Config, store: Store, check: PersonCheck): GoldLine[] {
  const answers = personAnswers(store, check);
  const graders = new Map(store.list("grader").map((entry) => [entry.key, entry.record]));
  const contentOf = (output: Hash): { content: Hash; text: string } | null => {
    const stored = store.get("output", output);
    const text = stored === undefined ? undefined : store.readContent(stored.record.content);
    return stored === undefined || text === undefined
      ? null
      : { content: stored.record.content, text: text.toString("utf8") };
  };
  const casesOf = personItemCases(config, store, check);
  const lines: GoldLine[] = [];
  for (const [item, verdict] of answers) {
    const answer = answerOf(verdict.value);
    const cases = casesOf.get(item);
    if (answer === null || cases === undefined) {
      continue;
    }
    const shown = verdict.outputs.map(contentOf);
    if (shown.some((entry) => entry === null)) {
      continue;
    }
    const caseList = [...cases]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, key]) => (key === null ? { id } : { id, key }));
    const identity = graders.get(verdict.grader)?.identity as { reviewer?: unknown } | undefined;
    const common = {
      ...(config.split === "practice" ? {} : { split: config.split }),
      answer,
      check: check.name,
      cases: caseList,
      verdict: verdict.value,
      reviewer: typeof identity?.reviewer === "string" ? identity.reviewer : "unknown",
      note: verdict.note,
    };
    const [one] = shown as { content: Hash; text: string }[];
    const shownKey = check.test.key ? (caseList[0]?.key ?? null) : null;
    lines.push(
      check.test.answer === "pick"
        ? {
            ...common,
            outputs: (shown as { content: Hash; text: string }[]).map((entry) => ({
              content: entry.content,
              output: entry.text,
            })),
          }
        : {
            ...common,
            content: one?.content as Hash,
            output: one?.text as string,
            ...(shownKey === null ? {} : { key: shownKey }),
          },
    );
  }
  const sortKey = (line: GoldLine): string =>
    `${line.content ?? (line.outputs ?? []).map((entry) => entry.content).join(",")} ${line.cases.map((entry) => entry.id).join(",")}`;
  return lines.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
}

/** A gold file's text: one canonical JSON line per item, ending with a newline. */
export function goldText(lines: readonly GoldLine[]): string {
  return lines.map((line) => `${canonicalJson(line as unknown as Json)}\n`).join("");
}

/** Reads a gold file back. Throws with the line number when a line is not a gold line. */
export function readGold(text: string): GoldLine[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      const value = JSON.parse(line) as GoldLine;
      if (
        typeof value !== "object" ||
        value === null ||
        value.verdict === undefined ||
        !Array.isArray(value.cases)
      ) {
        throw new Error(`gold line ${index + 1} is not a gold line`);
      }
      return value;
    });
}
