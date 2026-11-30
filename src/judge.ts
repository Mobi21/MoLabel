import { readFileSync } from "node:fs";
import { appliesToAny, type Check, type Config, type JudgeTest } from "./config.ts";
import { type JudgeItem, judgePrompt, readJudgeReply } from "./judge-prompt.ts";
import {
  type CalibrationRecord,
  canonicalJson,
  evaluationHash,
  type Hash,
  hashText,
  type Json,
  keyOf,
  RECORD_VERSION,
  type TrialRecord,
  type UsageRecord,
  type VerdictValue,
} from "./records.ts";
import { makeRoute } from "./routes/index.ts";
import type { Route, RouteSettings } from "./routes/types.ts";
import type { Store } from "./store.ts";

/** Makes the route a judge asks through. Tests pass their own to see each prompt. */
export type RouteMaker = (settings: RouteSettings) => Route;

export const defaultRouteMaker: RouteMaker = (settings) => makeRoute(settings);

export interface JudgeCheck extends Check {
  readonly test: JudgeTest;
}

/**
 * Whether a judge must pass its check: its check applies to a case whose verdicts can be asked
 * for. Those are the cases a plan includes, held-out ones only when `heldOut` is set, and any
 * held-out case that already has a trial MoLabel ran, since `grade` grades every finished trial
 * it ran. A judge
 * whose check applies to none of them is never asked, so it needs no check. A judge is never
 * asked about an imported trial either, so a case is not askable when every slot the config
 * gives it now, each variant's repeats 1 to `trials` under the current trial evaluation, holds
 * an imported trial. A slot MoLabel would run is askable, whatever was imported
 * elsewhere. Report, status, grade and calibrate all decide with this one rule.
 */
export function judgeNeeded(
  check: Check,
  config: Pick<Config, "cases"> & Partial<Pick<Config, "variants" | "trials" | "evaluation">>,
  trials: readonly Pick<TrialRecord, "case" | "variant" | "n" | "source" | "evaluation">[],
  heldOut: boolean,
): boolean {
  // Only a trial MoLabel ran is graded; an imported one, of any evaluation, never is.
  const ran = new Set(
    trials.filter((trial) => trial.source === undefined).map((trial) => trial.case),
  );
  const variants = new Set((config.variants ?? []).map((variant) => variant.key));
  const current = config.evaluation === undefined ? null : evaluationHash(config.evaluation);
  const imported = new Map<Hash, Set<string>>();
  for (const trial of trials) {
    if (
      trial.source !== undefined &&
      variants.has(trial.variant) &&
      trial.n <= (config.trials ?? 1) &&
      trial.evaluation === current
    ) {
      const slots = imported.get(trial.case) ?? new Set<string>();
      slots.add(`${trial.variant} ${trial.n}`);
      imported.set(trial.case, slots);
    }
  }
  const slotsPerCase = variants.size * (config.trials ?? 1);
  const askable = config.cases.filter(
    (testCase) =>
      (!testCase.record.heldOut || heldOut || ran.has(testCase.key)) &&
      !(slotsPerCase > 0 && (imported.get(testCase.key)?.size ?? 0) >= slotsPerCase),
  );
  return appliesToAny(check, askable);
}

export function isJudge(check: Check): check is JudgeCheck {
  return check.test.type === "judge";
}

/** A judge's answer to one item: the verdict and the judge's reason, which goes in its note. */
export interface ItemVerdict {
  readonly value: VerdictValue;
  readonly note: string | null;
}

export type BatchResult =
  | { readonly kind: "answered"; readonly verdicts: ItemVerdict[]; readonly usage: UsageRecord[] }
  /** The route reported a usage limit. Nothing about the items is known, so nothing is stored. */
  | { readonly kind: "limit"; readonly message: string; readonly usage: UsageRecord[] }
  | { readonly kind: "stopped" };

/**
 * Asks a judge about `items` in one call. A reply that holds no readable verdicts, or that
 * the route itself could not read, is asked once more. An item the reply leaves out or garbles
 * is unknown and the rest stand. A route that cannot answer, by an error, a timeout or a
 * refused login, makes every item unknown with the reason, never "no". A usage limit is
 * returned as such, so grading can pause instead.
 */
export async function askJudge(
  check: JudgeCheck,
  items: readonly JudgeItem[],
  routes: RouteMaker,
  stop?: AbortSignal,
): Promise<BatchResult> {
  const route = routes(check.test.route);
  const prompt = judgePrompt(check.test.question, items);
  const usage: UsageRecord[] = [];
  const all = (reason: string): ItemVerdict[] =>
    items.map(() => ({ value: { type: "unknown", reason }, note: null }));
  let problem = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const answer = await route.ask(prompt, {
      timeoutMs: Math.round(check.test.route.timeoutS * 1000),
      ...(stop === undefined ? {} : { stop }),
    });
    if (stop?.aborted) {
      return { kind: "stopped" };
    }
    if (!answer.ok) {
      if (answer.kind === "limit") {
        return { kind: "limit", message: answer.message, usage };
      }
      if (answer.kind !== "malformed") {
        return {
          kind: "answered",
          verdicts: all(`the judge could not answer (${answer.kind}): ${answer.message}`),
          usage,
        };
      }
      problem = `the route could not read the judge's output: ${answer.message}`;
      continue;
    }
    usage.push({
      v: RECORD_VERSION,
      kind: "usage",
      grader: check.graderKey,
      prompt: hashText(prompt),
      at: new Date().toISOString(),
      inputTokens: answer.usage.inputTokens,
      outputTokens: answer.usage.outputTokens,
      costUsd: answer.usage.costUsd,
      seconds: Math.round(answer.seconds * 1000) / 1000,
    });
    const read = readJudgeReply(answer.text, items.length);
    if (read !== null) {
      return {
        kind: "answered",
        verdicts: read.map((entry) => ({ value: entry.value, note: entry.reason })),
        usage,
      };
    }
    problem = "the judge's reply held no verdicts in the asked form";
  }
  return { kind: "answered", verdicts: all(`${problem}, twice`), usage };
}

/** One known-answer item: an output, the key the judge may see, and the right answer. */
export interface KnownItem extends JudgeItem {
  readonly answer: "yes" | "no";
}

/** Reads a known-answer file: one JSON object per line with `output`, `answer` and maybe `key`. */
export function readKnown(file: string, withParts?: boolean): { items: KnownItem[]; hash: Hash } {
  const text = readFileSync(file, "utf8");
  const items: KnownItem[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") {
      return;
    }
    let item: unknown;
    try {
      item = JSON.parse(line);
    } catch {
      throw new Error(`${file} line ${index + 1} is not JSON`);
    }
    const { output, answer, key, part } = (item ?? {}) as Record<string, unknown>;
    if (typeof output !== "string" || (answer !== "yes" && answer !== "no")) {
      throw new Error(`${file} line ${index + 1} needs "output" text and "answer" "yes" or "no"`);
    }
    if (key !== undefined && typeof key !== "string") {
      throw new Error(`${file} line ${index + 1}: "key" must be text`);
    }
    // The items must ask what grading asks: a part each for a check on parts, and none otherwise,
    // or the check would certify a prompt that grading never sends.
    if (withParts === true && part === undefined) {
      throw new Error(
        `${file} line ${index + 1} has no "part", and its check grades parts: every item needs the part it asks about`,
      );
    }
    if (withParts === false && part !== undefined) {
      throw new Error(
        `${file} line ${index + 1} has a "part", and its check grades whole outputs: no item may have one`,
      );
    }
    if (part !== undefined && (typeof part !== "object" || part === null || Array.isArray(part))) {
      throw new Error(
        `${file} line ${index + 1}: "part" must be an object, the part the judge is asked about`,
      );
    }
    items.push({
      output,
      answer,
      key: typeof key === "string" ? key : null,
      ...(part === undefined ? {} : { part: canonicalJson(part as Json) }),
    });
  });
  return { items, hash: hashText(text) };
}

/** The reason of a judge whose items can be read but that has not been checked on them. */
export const UNCHECKED = "molabel calibrate checks it";

export type JudgeStatus =
  | { readonly state: "passed" | "failed"; readonly record: CalibrationRecord }
  | { readonly state: "not checked"; readonly reason: string };

/** The key a judge's check of `known` under its pass rule is stored under. */
function calibrationKey(check: JudgeCheck, known: Hash): Hash {
  return keyOf({
    v: RECORD_VERSION,
    kind: "calibration",
    grader: check.graderKey,
    known,
    rule: { share: check.test.pass.share, minPerAnswer: check.test.pass.minPerAnswer },
    yes: { items: 0, right: 0 },
    no: { items: 0, right: 0 },
    passed: false,
  });
}

/** Whether this exact judge has passed its check on the current known-answer items. */
export function judgeStatus(check: JudgeCheck, store: Store | null): JudgeStatus {
  if (check.test.known === null) {
    return { state: "not checked", reason: `checks.${check.name} names no known-answer items` };
  }
  let hash: Hash;
  try {
    hash = readKnown(check.test.known, check.parts !== null).hash;
  } catch (error) {
    return { state: "not checked", reason: (error as Error).message };
  }
  const record = store?.get("calibration", calibrationKey(check, hash))?.record;
  if (record === undefined) {
    return { state: "not checked", reason: UNCHECKED };
  }
  return { state: record.passed ? "passed" : "failed", record };
}

/** The pass rule: enough items of each right answer, and enough of each answered right. */
export function passes(
  yes: CalibrationRecord["yes"],
  no: CalibrationRecord["no"],
  rule: CalibrationRecord["rule"],
): boolean {
  return [yes, no].every(
    (side) => side.items >= rule.minPerAnswer && side.right >= rule.share * side.items,
  );
}

export type CalibrateResult =
  | { readonly kind: "checked"; readonly record: CalibrationRecord; readonly fresh: boolean }
  | { readonly kind: "limit"; readonly message: string }
  | { readonly kind: "stopped" }
  /** The route could not answer some items, so the check says nothing about the judge. */
  | { readonly kind: "unfinished"; readonly reason: string }
  | { readonly kind: "no items"; readonly reason: string };

/**
 * Runs the judge check: asks the judge about every known-answer item, in its own batch size,
 * and stores whether it passed. An unknown answer counts as wrong. A route that could not
 * answer stores nothing, so the same command checks again. Usage is stored as it is spent.
 */
export async function calibrate(
  check: JudgeCheck,
  store: Store,
  routes: RouteMaker,
  stop?: AbortSignal,
): Promise<CalibrateResult> {
  if (check.test.known === null) {
    return { kind: "no items", reason: `checks.${check.name} names no known-answer items (known)` };
  }
  let known: { items: KnownItem[]; hash: Hash };
  try {
    known = readKnown(check.test.known, check.parts !== null);
  } catch (error) {
    return { kind: "no items", reason: (error as Error).message };
  }
  const existing = store.get("calibration", calibrationKey(check, known.hash));
  if (existing !== undefined) {
    return { kind: "checked", record: existing.record, fresh: false };
  }
  store.commit({ records: [check.record, check.grader] });
  const tally = { yes: { items: 0, right: 0 }, no: { items: 0, right: 0 } };
  for (let start = 0; start < known.items.length; start += check.test.batch) {
    const batch = known.items.slice(start, start + check.test.batch);
    const result = await askJudge(check, batch, routes, stop);
    if (result.kind === "stopped") {
      return result;
    }
    store.commit({ records: result.usage });
    if (result.kind === "limit") {
      return { kind: "limit", message: result.message };
    }
    const failed = result.verdicts.find(
      (entry) =>
        entry.value.type === "unknown" &&
        entry.value.reason.startsWith("the judge could not answer"),
    );
    if (failed !== undefined && failed.value.type === "unknown") {
      return { kind: "unfinished", reason: failed.value.reason };
    }
    batch.forEach((item, index) => {
      const side = tally[item.answer];
      side.items += 1;
      if (result.verdicts[index]?.value.type === item.answer) {
        side.right += 1;
      }
    });
  }
  const rule = { share: check.test.pass.share, minPerAnswer: check.test.pass.minPerAnswer };
  const record: CalibrationRecord = {
    v: RECORD_VERSION,
    kind: "calibration",
    grader: check.graderKey,
    known: known.hash,
    rule,
    yes: tally.yes,
    no: tally.no,
    passed: passes(tally.yes, tally.no, rule),
  };
  store.commit({ records: [record] });
  return { kind: "checked", record, fresh: true };
}

/** How a judge was checked, in a sentence. */
export function statusText(status: JudgeStatus): string {
  if (status.state === "not checked") {
    return `judge not checked: ${status.reason}`;
  }
  const { yes, no, rule } = status.record;
  const items = yes.items + no.items;
  const right = yes.right + no.right;
  const share = items === 0 ? 0 : (right / items) * 100;
  return `judge ${status.state} its check on ${items} known-answer items: ${right} right (${share.toFixed(1)}%); yes ${yes.right}/${yes.items}, no ${no.right}/${no.items}; it needs ${rule.minPerAnswer} of each and ${(rule.share * 100).toFixed(0)}% of each right`;
}
