import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  atStage,
  type Case,
  type Check,
  type CommandTest,
  type Config,
  type ContextText,
  checkApplies,
  checkStages,
  OWN_MEASUREMENT,
  type Part,
  PROJECT_PLACEHOLDER,
} from "./config.ts";
import {
  askJudge,
  defaultRouteMaker,
  isJudge,
  type JudgeCheck,
  judgeNeeded,
  judgeStatus,
  type RouteMaker,
  statusText,
} from "./judge.ts";
import type { JudgeItem } from "./judge-prompt.ts";
import { discardedTrials, finishedTrials } from "./plan.ts";
import {
  canonicalJson,
  evaluationHash,
  type GraderRecord,
  type Hash,
  hashJson,
  hashText,
  type Json,
  keyOf,
  type MeasurementRecord,
  RECORD_VERSION,
  type TrialRecord,
  type UsageRecord,
  type VerdictRecord,
  type VerdictValue,
} from "./records.ts";
import { commandEnvironment, failureReason, runCommand } from "./runner.ts";
import { updatePendingLimits } from "./second-judge-limits.ts";
import type { Store, Stored } from "./store.ts";

/** The verdict a check gives one trial, before it is answered. */
export interface Wanted {
  readonly check: Check;
  readonly case: Case;
  /** Key of the stage's output, or null when the trial did not write that stage. */
  readonly output: Hash | null;
  /** The verdict's key: the store holds it when this check has been answered for this trial. */
  readonly key: Hash;
  readonly verdict: Omit<VerdictRecord, "value">;
  /** For a check on parts: the part this verdict answers. */
  readonly part: Part | null;
}

/**
 * The verdict record a check asks for on a trial. It names the stage's output and, for a
 * check that reads the key, the key's hash as context. Two trials with the same output and
 * the same key share the verdict, since a code check's answer depends on nothing else. A
 * trial that did not write the stage gets a verdict of its own, with the trial as context.
 */
/**
 * The grader of the verdicts `molabel import` stores from one source: named for the source,
 * so they are never taken for MoLabel's own grading of the same check.
 */
export function importedGrader(source: string, check: Check): GraderRecord {
  return { v: RECORD_VERSION, kind: "grader", by: check.record.by, identity: { imported: source } };
}

/** The key of the grader whose verdicts a trial reads: its source's for an imported trial. */
export function graderOf(check: Check, trial: TrialRecord): Hash {
  return trial.source === undefined ? check.graderKey : keyOf(importedGrader(trial.source, check));
}

/** Verdicts for equal outputs can be shared only within one split. */
export function splitContext(split: string | undefined, context: Hash | null): Hash {
  return hashJson({ split: split ?? "practice", context });
}

export function wantedVerdict(check: Check, trial: Stored<"trial">, testCase: Case): Wanted {
  const output = trial.record.stages.find((stage) => stage.name === check.stage)?.output ?? null;
  const verdict: Omit<VerdictRecord, "value"> = {
    v: RECORD_VERSION,
    kind: "verdict",
    case: testCase.key,
    check: check.key,
    outputs: output === null ? [] : [output],
    // A trial that did not write the stage gets a verdict of its own.
    context: splitContext(
      testCase.record.split,
      withSource(
        check,
        testCase,
        output === null ? trial.key : check.test.key ? testCase.record.key : null,
      ),
    ),
    grader: graderOf(check, trial.record),
    note: null,
    // A check on several stages names the stage on every verdict, parts included.
    ...(check.perStage ? { stage: check.stage } : {}),
  };
  const key = keyOf({ ...verdict, value: { type: "yes" } });
  return { check, case: testCase, output, key, verdict, part: null };
}

/**
 * The case's context for the check's stage, for a judged check with `context = true`: the text
 * the judge is shown, or why there is none. Null for every other check.
 */
export function contextFor(check: Check, testCase: Case): ContextText | { error: string } | null {
  if (check.test.type !== "judge" || !check.test.context) {
    return null;
  }
  return (
    testCase.context?.get(check.stage)?.read() ?? {
      error: `case ${testCase.record.id} names no context for stage ${check.stage}`,
    }
  );
}

/**
 * A verdict's context with the case's context folded in, for a check that shows it: the
 * file's content hash, or the reason it has none, so editing one case's context file, or
 * adding a missing one, asks again for that case's verdicts only.
 */
function withSource(check: Check, testCase: Case, context: Hash | null): Hash | null {
  const source = contextFor(check, testCase);
  if (source === null) {
    return context;
  }
  return hashJson({ context, source: "hash" in source ? source.hash : { missing: source.error } });
}

/** A second judge's share: the sample its first judge sets. */
export function sampleOf(config: Pick<Config, "checks" | "secondJudges">, second: Check): number {
  const first = config.checks.find((entry) => entry.name === config.secondJudges.get(second.name));
  return first?.test.type === "judge" ? first.test.sample : 1;
}

/**
 * Whether an item is in a second judge's sample: the first 8 hex digits of the SHA-256 of
 * "molabel sample " and the item's identity, read as a number and divided by 2^32, fall below
 * `share`. The answer depends on the item alone, so a rerun, a resume or an added case never
 * changes it, and a smaller share's sample lies inside a larger one's.
 */
export function inSample(identity: string, share: number): boolean {
  if (share >= 1) {
    return true;
  }
  const value = Number.parseInt(hashText(`molabel sample ${identity}`).slice(0, 8), 16) / 2 ** 32;
  return value < share;
}

/**
 * The identity of the item a verdict answers, the same for both judges of a pair: the outputs,
 * the context, the part and the stage, without the check or the grader.
 */
export function itemIdentity(wanted: Wanted): string {
  const { check, case: testCase, output, part } = wanted;
  return hashJson({
    output,
    context: withSource(check, testCase, check.test.key ? testCase.record.key : null),
    part: part === null ? null : { id: part.id, data: part.data },
    stage: check.stage,
  });
}

/**
 * Every verdict a check asks for on a trial: one for a check on whole outputs, and one per
 * part for a check on parts. A part verdict names its part's id, and its context holds the
 * part's data with the whole-output context, so editing one part asks for that part again and
 * nothing else. A check that does not apply to the case, such as one whose case has no parts
 * in its list, asks for none: the report reads it as "does not apply" from the case. A check on
 * several stages asks, on each stage the case has, what a check on that stage alone asks.
 */
export function wantedVerdicts(check: Check, trial: Stored<"trial">, testCase: Case): Wanted[] {
  if (check.stages !== undefined) {
    return checkStages(check, testCase).flatMap((stage) =>
      wantedVerdicts(atStage(check, stage), trial, testCase),
    );
  }
  const whole = wantedVerdict(check, trial, testCase);
  if (check.parts === null) {
    return [whole];
  }
  if (!checkApplies(check, testCase)) {
    return [];
  }
  return (testCase.parts.get(check.parts) ?? []).map((part) => {
    const verdict: Omit<VerdictRecord, "value"> = {
      ...whole.verdict,
      context: hashJson({ context: whole.verdict.context, part: part.data }),
      part: part.id,
    };
    return { ...whole, verdict, key: keyOf({ ...verdict, value: { type: "yes" } }), part };
  });
}

const unknown = (reason: string): VerdictValue => ({ type: "unknown", reason });
/** The verdict of a check on a stage its case does not have: no command runs, no judge is asked. */
const NOT_APPLICABLE: VerdictValue = { type: "na" };

/**
 * Splits items into batches of at most `size`, keeping together the items of one group, such
 * as the parts of one slot: a batch holds whole groups, and a group is split only when it
 * alone has more items than `size`. Items keep their order.
 */
export function keepTogether<T>(
  items: readonly T[],
  size: number,
  groupOf: (item: T) => unknown,
): T[][] {
  const groups: T[][] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last !== undefined && groupOf(last[0] as T) === groupOf(item)) {
      last.push(item);
    } else {
      groups.push([item]);
    }
  }
  const batches: T[][] = [];
  let current: T[] = [];
  for (const group of groups) {
    if (current.length > 0 && current.length + group.length > size) {
      batches.push(current);
      current = [];
    }
    for (let start = 0; start < group.length; start += size) {
      const piece = group.slice(start, start + size);
      if (piece.length === size || start + size < group.length) {
        if (current.length > 0) {
          batches.push(current);
          current = [];
        }
        batches.push(piece);
      } else {
        current.push(...piece);
      }
    }
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

/** Which count of grade's summary a verdict adds to. */
function countOf(value: VerdictValue): "yes" | "no" | "unknown" | "score" | "na" {
  switch (value.type) {
    case "yes":
    case "no":
    case "unknown":
    case "score":
    case "na":
      return value.type;
    default:
      return "unknown";
  }
}
const yesNo = (pass: boolean): VerdictValue => ({ type: pass ? "yes" : "no" });

function parseJson(text: string): { ok: true; value: Json } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as Json };
  } catch {
    return { ok: false };
  }
}

/**
 * Whether a plain decimal is above 1, read from its digits: converting first would round
 * 1.00000000000000001 down to 1.
 */
function aboveOne(text: string): boolean {
  const [whole = "", fraction = ""] = text.split(".");
  const digits = whole.replace(/^0+/, "");
  return (
    digits.length > 1 ||
    (digits === "1" && /[1-9]/.test(fraction)) ||
    (digits !== "" && digits > "1")
  );
}

/** A plain decimal number, with no sign, exponent or other text. */
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * Reads what a check command wrote to its answer file, with whitespace at either end ignored:
 * `yes`, `no`, `na` when the check does not apply to this output, or a number from 0 to 1,
 * stored as a score that counts as that share of a yes. Anything else, a number outside 0 to 1,
 * or no file, is unknown.
 */
function readAnswer(file: string): VerdictValue {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    return unknown("the check command exited 0 without writing an answer to its answer file");
  }
  return answerFromText(text);
}

/** One answer's text, read as `readAnswer` reads an answer file. */
function answerFromText(text: string): VerdictValue {
  if (text === "yes" || text === "no" || text === "na") {
    return { type: text };
  }
  const shown = text.length > 40 ? `${text.slice(0, 40)}...` : text;
  if (DECIMAL.test(text)) {
    return aboveOne(text)
      ? unknown(`the check command wrote the score ${shown}, which is above 1`)
      : { type: "score", score: Number(text) };
  }
  return unknown(
    `the check command wrote ${JSON.stringify(shown)} to its answer file, where yes, no, na or a number from 0 to 1 was expected`,
  );
}

/**
 * Runs a check command in an empty folder holding `output`, the stage's content, and `key`
 * when the check reads it. The command answers by exiting 0 after writing `yes` or `no` to
 * the file MOLABEL_ANSWER_FILE names. Any other ending is unknown, so a script that crashes
 * is never read as "no", whatever its exit code. The command runs like the run command: no
 * shell, input closed, and its whole process tree ended at the timeout. Returns null when
 * `stop` ended it.
 */
async function askCommand(
  test: CommandTest,
  stage: string,
  content: Buffer,
  expected: string | null,
  project: string,
  stop: AbortSignal | undefined,
): Promise<VerdictValue | null> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-check-"));
  try {
    const output = join(folder, "output");
    writeFileSync(output, content);
    const answerFile = join(folder, "answer");
    const extra: Record<string, string> = {
      MOLABEL_OUTPUT_FILE: output,
      MOLABEL_ANSWER_FILE: answerFile,
      MOLABEL_STAGE: stage,
    };
    if (expected !== null) {
      extra.MOLABEL_KEY_FILE = join(folder, "key");
      writeFileSync(extra.MOLABEL_KEY_FILE, expected);
    }
    const argv = test.command.map((part) => part.replaceAll(PROJECT_PLACEHOLDER, project));
    const timeoutMs = Math.round(test.timeoutS * 1000);
    const ended = await runCommand(argv, folder, commandEnvironment(extra), timeoutMs, stop);
    if (ended.cut === "stopped") {
      return null;
    }
    const reason = failureReason(ended, argv[0] as string, timeoutMs);
    return reason === null ? readAnswer(answerFile) : unknown(`the check command ${reason}`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Runs a check command once for every part of one output: the parts go in the file
 * MOLABEL_PARTS_FILE names, as a JSON list, and the command writes to its answer file a JSON
 * object from part id to answer, each read as an answer file is read. A part it leaves out, or
 * answers wrongly, is unknown alone; a crash, a timeout or an answer file that is not such an
 * object makes every part unknown. Returns null when `stop` ended it.
 */
async function askPartsCommand(
  test: CommandTest,
  stage: string,
  content: Buffer,
  expected: string | null,
  parts: readonly Part[],
  project: string,
  stop: AbortSignal | undefined,
): Promise<Map<string, VerdictValue> | null> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-check-"));
  const every = (value: VerdictValue) => new Map(parts.map((part) => [part.id, value]));
  try {
    const output = join(folder, "output");
    writeFileSync(output, content);
    const answerFile = join(folder, "answer");
    const partsFile = join(folder, "parts.json");
    writeFileSync(partsFile, JSON.stringify(parts.map((part) => part.data)));
    const extra: Record<string, string> = {
      MOLABEL_OUTPUT_FILE: output,
      MOLABEL_ANSWER_FILE: answerFile,
      MOLABEL_PARTS_FILE: partsFile,
      MOLABEL_STAGE: stage,
    };
    if (expected !== null) {
      extra.MOLABEL_KEY_FILE = join(folder, "key");
      writeFileSync(extra.MOLABEL_KEY_FILE, expected);
    }
    const argv = test.command.map((part) => part.replaceAll(PROJECT_PLACEHOLDER, project));
    const timeoutMs = Math.round(test.timeoutS * 1000);
    const ended = await runCommand(argv, folder, commandEnvironment(extra), timeoutMs, stop);
    if (ended.cut === "stopped") {
      return null;
    }
    const reason = failureReason(ended, argv[0] as string, timeoutMs);
    if (reason !== null) {
      return every(unknown(`the check command ${reason}`));
    }
    let answers: unknown;
    try {
      answers = JSON.parse(readFileSync(answerFile, "utf8"));
    } catch {
      return every(
        unknown("the check command did not write a JSON object of answers to its answer file"),
      );
    }
    if (typeof answers !== "object" || answers === null || Array.isArray(answers)) {
      return every(
        unknown("the check command did not write a JSON object of answers to its answer file"),
      );
    }
    const given = answers as Record<string, unknown>;
    return new Map(
      parts.map((part): [string, VerdictValue] => {
        const said = Object.hasOwn(given, part.id) ? given[part.id] : undefined;
        if (typeof said === "string") {
          return [part.id, answerFromText(said.trim())];
        }
        if (typeof said === "number") {
          return [
            part.id,
            Number.isFinite(said) && said >= 0 && said <= 1
              ? { type: "score", score: said }
              : unknown(
                  `the check command gave part ${part.id} the number ${said}, outside 0 to 1`,
                ),
          ];
        }
        return [part.id, unknown(`the check command gave no answer for part ${part.id}`)];
      }),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Answers every part of one output for a command check on parts, in one process. A check that
 * cannot be made gives every part "unknown" with the reason, never "no".
 */
async function answerParts(
  wanted: readonly Wanted[],
  store: Store,
  project: string,
  stop?: AbortSignal,
): Promise<Map<string, VerdictValue> | null> {
  const first = wanted[0] as Wanted;
  const parts = wanted.map((entry) => entry.part as Part);
  const every = (value: VerdictValue) => new Map(parts.map((part) => [part.id, value]));
  const { check } = first;
  if (first.output === null) {
    return every(unknown(`the trial wrote no ${check.stage} stage`));
  }
  const output = store.get("output", first.output);
  const content = output === undefined ? undefined : store.readContent(output.record.content);
  if (content === undefined) {
    return every(unknown(`the ${check.stage} output is not in the store`));
  }
  const expected = check.test.key ? first.case.expected : null;
  if (check.test.key && expected === null) {
    return every(unknown(`case ${first.case.record.id} has no key`));
  }
  return askPartsCommand(
    check.test as CommandTest,
    check.stage,
    content,
    expected,
    parts,
    project,
    stop,
  );
}

/**
 * Answers one wanted verdict. A check that cannot be made gives "unknown" with the reason,
 * never "no": the stage is missing, the case has no key, the key is not JSON, or the command
 * did not exit 0 with an answer. The key is read before the output, so a bad key is unknown
 * whatever the output holds. Returns null when `stop` ended a command.
 */
export async function answer(
  wanted: Wanted,
  store: Store,
  project: string,
  stop?: AbortSignal,
): Promise<VerdictValue | null> {
  const { check } = wanted;
  const { test } = check;
  if (!checkApplies(check, wanted.case)) {
    return NOT_APPLICABLE;
  }
  if (wanted.output === null) {
    return unknown(`the trial wrote no ${check.stage} stage`);
  }
  const output = store.get("output", wanted.output);
  const content = output === undefined ? undefined : store.readContent(output.record.content);
  if (content === undefined) {
    return unknown(`the ${check.stage} output is not in the store`);
  }
  const noKey = unknown(`case ${wanted.case.record.id} has no key`);
  const expected = test.key ? wanted.case.expected : null;
  if (test.key && expected === null) {
    return noKey;
  }
  const text = content.toString("utf8");
  switch (test.type) {
    case "contains":
    case "equals": {
      const target = test.key ? expected : test.value;
      if (target === null) {
        return noKey;
      }
      return yesNo(
        test.type === "contains" ? text.includes(target) : text.trim() === target.trim(),
      );
    }
    case "json": {
      const key = expected === null ? null : parseJson(expected);
      if (key !== null && !key.ok) {
        return unknown(`the key of case ${wanted.case.record.id} is not JSON`);
      }
      const parsed = parseJson(text);
      if (!parsed.ok) {
        return yesNo(false);
      }
      const value = parsed.value;
      if (test.fields.length > 0) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return yesNo(false);
        }
        if (!test.fields.every((field) => Object.hasOwn(value, field))) {
          return yesNo(false);
        }
      }
      return yesNo(key === null || canonicalJson(value) === canonicalJson(key.value));
    }
    case "command":
      return askCommand(test, check.stage, content, expected, project, stop);
    case "judge":
      throw new Error("a judge check is answered in batches by grade, not one at a time");
    case "person":
      throw new Error("a person check is answered in molabel review, not by grade");
  }
}

/**
 * The named numbers a trial reports in the measurements stage: a JSON object of finite
 * numbers. Returns a problem instead when the stage is not one.
 */
export function readMeasurements(
  trial: Stored<"trial">,
  stage: string,
  store: Store,
): MeasurementRecord[] | string {
  const output = trial.record.stages.find((entry) => entry.name === stage)?.output;
  if (output === undefined) {
    return [];
  }
  const stored = store.get("output", output);
  const content = stored === undefined ? undefined : store.readContent(stored.record.content);
  const parsed = content === undefined ? { ok: false as const } : parseJson(String(content));
  if (
    !parsed.ok ||
    typeof parsed.value !== "object" ||
    parsed.value === null ||
    Array.isArray(parsed.value)
  ) {
    return `the ${stage} stage is not a JSON object of numbers`;
  }
  const records: MeasurementRecord[] = [];
  for (const [name, value] of Object.entries(parsed.value)) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `measurement ${name} in the ${stage} stage is not a finite number`;
    }
    if (name.startsWith(OWN_MEASUREMENT)) {
      return `measurement ${name}: names starting with ${OWN_MEASUREMENT} are molabel's own`;
    }
    records.push({ v: RECORD_VERSION, kind: "measurement", trial: trial.key, name, value, stage });
  }
  return records;
}

export interface GradeSummary {
  /** Checks on trials answered by this call, split into yes, no and unknown. */
  readonly graded: number;
  readonly yes: number;
  readonly no: number;
  readonly unknown: number;
  /** Checks answered with a score from 0 to 1. Present only when there are some. */
  readonly scored?: number;
  /** Checks whose command said they do not apply. Present only when there are some. */
  readonly notApplicable?: number;
  /**
   * Verdict records this call stored. Fewer than `graded` when trials with the same output
   * and key share a verdict.
   */
  readonly verdicts: number;
  /** Checks on trials whose verdict was stored before this call. */
  readonly alreadyStored: number;
  /** Measurement records this call stored. */
  readonly measurements: number;
  /** Trials whose measurements stage could not be read, one line each. */
  readonly problems: readonly string[];
  /** Each judged check, how its judge was checked, and whether grade refused to use it. */
  readonly judges: readonly {
    readonly check: string;
    readonly status: string;
    readonly refused: boolean;
  }[];
  readonly secondJudgeLimits?: readonly { readonly check: string; readonly message: string }[];
  /** A primary usage limit pauses grading. Each limited second judge can resume separately. */
  readonly limit: { readonly check: string; readonly message: string } | null;
  /** What this call's judge calls used. A total counts only the calls that reported it. */
  readonly usage: UsageTotals;
}

export interface UsageTotals {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  /** Calls that did not report tokens, and that did not report a cost. */
  readonly tokensUnknown: number;
  readonly costUnknown: number;
}

export function usageTotals(records: readonly UsageRecord[]): UsageTotals {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let tokensUnknown = 0;
  let costUnknown = 0;
  for (const record of records) {
    if (record.inputTokens === null || record.outputTokens === null) {
      tokensUnknown += 1;
    }
    inputTokens += record.inputTokens ?? 0;
    outputTokens += record.outputTokens ?? 0;
    if (record.costUsd === null) {
      costUnknown += 1;
    } else {
      costUsd += record.costUsd;
    }
  }
  return { calls: records.length, inputTokens, outputTokens, costUsd, tokensUnknown, costUnknown };
}

/**
 * What a judge is shown for one wanted verdict, or the unknown it gets without a call: the
 * trial wrote no such stage, the output is not stored, or the case has no key to show.
 */
function judgeItem(wanted: Wanted, store: Store): JudgeItem | VerdictValue {
  const { check } = wanted;
  if (!checkApplies(check, wanted.case)) {
    return NOT_APPLICABLE;
  }
  if (wanted.output === null) {
    return unknown(`the trial wrote no ${check.stage} stage`);
  }
  const output = store.get("output", wanted.output);
  const content = output === undefined ? undefined : store.readContent(output.record.content);
  if (content === undefined) {
    return unknown(`the ${check.stage} output is not in the store`);
  }
  if (check.test.key && wanted.case.expected === null) {
    return unknown(`case ${wanted.case.record.id} has no key`);
  }
  const source = contextFor(check, wanted.case);
  if (source !== null && !("text" in source)) {
    return unknown(source.error);
  }
  return {
    output: content.toString("utf8"),
    key: check.test.key ? wanted.case.expected : null,
    ...(wanted.part === null ? {} : { part: canonicalJson(wanted.part.data) }),
    ...(source === null ? {} : { context: source.text }),
  };
}

/**
 * The trials grading looks at: for each variant, case and repeat in the config, the attempt
 * that finished under the current evaluation settings and is not discarded. The config holds one
 * split's cases, so only that split's trials are graded.
 */
export function gradedTrials(
  config: Config,
  trials: readonly Stored<"trial">[],
  discarded: ReadonlySet<Hash>,
): { trial: Stored<"trial">; case: Case; variant: string }[] {
  const cases = new Map(config.cases.map((entry) => [entry.key, entry]));
  const variants = new Map(config.variants.map((variant) => [variant.key, variant.name]));
  const found = [];
  for (const entry of finishedTrials(
    trials,
    evaluationHash(config.evaluation),
    discarded,
  ).values()) {
    const testCase = cases.get(entry.record.case);
    const variant = variants.get(entry.record.variant);
    // An imported trial is graded only by its import: its outputs are not what the system wrote.
    if (
      testCase !== undefined &&
      variant !== undefined &&
      entry.record.n <= config.trials &&
      entry.record.source === undefined
    ) {
      found.push({ trial: entry, case: testCase, variant });
    }
  }
  return found;
}

function describe(trial: TrialRecord, testCase: Case, variant: string): string {
  return `${variant} ${testCase.record.id} trial ${trial.n}`;
}

/**
 * Fills in what is missing: the verdicts the config's checks ask for on every finished trial,
 * minus the verdicts stored, and the measurements the trials report. No trial is run. Each
 * trial's new verdicts and measurements are stored as one group as soon as they are known.
 */
export async function grade(
  config: Config,
  project: string,
  store: Store,
  stop?: AbortSignal,
  routes: RouteMaker = defaultRouteMaker,
): Promise<GradeSummary> {
  store.commit({
    records: config.checks.flatMap((check) => [check.record, check.grader]),
  });
  // A judge's verdicts count only once that exact judge has passed its check, so an unchecked
  // judge is not asked at all.
  const judges = config.checks.filter(isJudge).map((check) => {
    if (
      !judgeNeeded(
        check,
        config,
        store.list("trial").map((entry) => entry.record),
      )
    ) {
      return {
        check: check.name,
        status: "judge not needed: its check applies to no case",
        refused: false,
      };
    }
    const status = judgeStatus(check, store, config.split);
    return { check: check.name, status: statusText(status), refused: status.state !== "passed" };
  });
  const refused = new Set(judges.filter((entry) => entry.refused).map((entry) => entry.check));
  const judged = new Map<
    string,
    { check: JudgeCheck; items: { wanted: Wanted; item: JudgeItem }[] }
  >();
  const counts = {
    yes: 0,
    no: 0,
    unknown: 0,
    score: 0,
    na: 0,
    verdicts: 0,
    alreadyStored: 0,
    measurements: 0,
  };
  const problems: string[] = [];
  const work: {
    wanted: Wanted[];
    /** A command check's missing parts of one output, answered by one process. */
    partRuns: Wanted[][];
    measurements: MeasurementRecord[];
  }[] = [];
  // Trials with the same output and key want the same verdict. It is answered once, and
  // this counts the checks on trials it answers.
  const queued = new Map<Hash, number>();
  // Judged verdicts that need no call, such as for a missing stage.
  const immediate: VerdictRecord[] = [];
  for (const { trial, case: testCase, variant } of gradedTrials(
    config,
    store.list("trial"),
    discardedTrials(store),
  )) {
    const wanted: Wanted[] = [];
    const partRuns: Wanted[][] = [];
    for (const check of config.checks) {
      // A person answers a person check in molabel review; grade never does.
      if (check.test.type === "person") {
        continue;
      }
      // A refused judge is not asked, but what needs no judge, such as a missing stage or
      // context, is still stored.
      const unasked = refused.has(check.name);
      const missingParts: Wanted[] = [];
      // A second judge is asked only about the items in its sample.
      const share =
        config.secondJudges.has(check.name) && check.test.type === "judge"
          ? sampleOf(config, check)
          : 1;
      for (const verdict of wantedVerdicts(check, trial, testCase).filter(
        (entry) => share >= 1 || inSample(itemIdentity(entry), share),
      )) {
        if (store.has("verdict", verdict.key)) {
          counts.alreadyStored += 1;
        } else {
          const sharing = queued.get(verdict.key);
          queued.set(verdict.key, (sharing ?? 0) + 1);
          if (sharing === undefined && isJudge(check)) {
            const item = judgeItem(verdict, store);
            if ("type" in item) {
              immediate.push({ ...verdict.verdict, value: item });
            } else if (unasked) {
              queued.delete(verdict.key);
            } else {
              const entry = judged.get(check.name) ?? { check, items: [] };
              judged.set(check.name, entry);
              entry.items.push({ wanted: verdict, item });
            }
          } else if (sharing === undefined && verdict.part !== null) {
            missingParts.push(verdict);
          } else if (sharing === undefined) {
            wanted.push(verdict);
          }
        }
      }
      // A check command answers the parts of one output in one run, so each stage of a check
      // on several stages is a run of its own.
      for (const stage of new Set(missingParts.map((entry) => entry.check.stage))) {
        partRuns.push(missingParts.filter((entry) => entry.check.stage === stage));
      }
    }
    let measurements: MeasurementRecord[] = [];
    if (config.measurements !== null) {
      const read = readMeasurements(trial, config.measurements, store);
      if (typeof read === "string") {
        problems.push(`${describe(trial.record, testCase, variant)}: ${read}`);
      } else {
        measurements = read.filter((record) => !store.has("measurement", keyOf(record)));
      }
    }
    if (wanted.length > 0 || partRuns.length > 0 || measurements.length > 0) {
      work.push({ wanted, partRuns, measurements });
    }
  }

  let next = 0;
  const worker = async (): Promise<void> => {
    for (let item = work[next++]; item !== undefined; item = work[next++]) {
      const verdicts: VerdictRecord[] = [];
      for (const wanted of item.wanted) {
        if (stop?.aborted || broken) {
          return;
        }
        const value = await answer(wanted, store, project, stop);
        if (value === null) {
          return;
        }
        verdicts.push({ ...wanted.verdict, value });
      }
      for (const run of item.partRuns) {
        if (stop?.aborted || broken) {
          return;
        }
        const values = await answerParts(run, store, project, stop);
        if (values === null) {
          return;
        }
        for (const wanted of run) {
          const value =
            values.get((wanted.part as Part).id) ?? unknown("the check command gave no answer");
          verdicts.push({ ...wanted.verdict, value });
        }
      }
      store.commit({ records: [...verdicts, ...item.measurements] });
      for (const verdict of verdicts) {
        const answered = queued.get(keyOf(verdict)) ?? 1;
        counts[countOf(verdict.value)] += answered;
      }
      counts.verdicts += verdicts.length;
      counts.measurements += item.measurements.length;
    }
  };
  // As in the runner: an error is reported only after every worker has stopped, so the
  // caller never releases the run lock while a check command is still running.
  let broken = false;
  const ended = await Promise.allSettled(
    Array.from({ length: Math.min(config.concurrency, work.length) }, () =>
      worker().catch((error: unknown) => {
        broken = true;
        throw error;
      }),
    ),
  );
  const failure = ended.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") {
    throw failure.reason;
  }
  const tally = (verdicts: readonly VerdictRecord[]): void => {
    for (const verdict of verdicts) {
      const answered = queued.get(keyOf(verdict)) ?? 1;
      counts[countOf(verdict.value)] += answered;
    }
    counts.verdicts += verdicts.length;
  };
  if (immediate.length > 0) {
    store.commit({ records: immediate });
    tally(immediate);
  }

  // Each judged check's items go to its judge in batches of its batch size. A usage limit
  // stops new batches; what was answered is stored, and the limited batch is left ungraded.
  const batches: { check: JudgeCheck; items: { wanted: Wanted; item: JudgeItem }[] }[] = [];
  for (const { check, items } of judged.values()) {
    for (const batch of keepTogether(
      items,
      check.test.batch,
      (entry) => `${entry.wanted.case.key} ${entry.wanted.output}`,
    )) {
      batches.push({ check, items: batch });
    }
  }
  const spent: UsageRecord[] = [];
  let limit: GradeSummary["limit"] = null;
  const secondJudgeLimits = new Map<string, { check: string; message: string }>();
  const runBatches = async (queue: typeof batches) => {
    let nextBatch = 0;
    const judgeWorker = async (): Promise<void> => {
      for (let batch = queue[nextBatch++]; batch !== undefined; batch = queue[nextBatch++]) {
        if (stop?.aborted || limit !== null) {
          return;
        }
        if (secondJudgeLimits.has(batch.check.name)) continue;
        const result = await askJudge(
          batch.check,
          batch.items.map((entry) => entry.item),
          routes,
          stop,
        );
        if (result.kind === "stopped") {
          return;
        }
        const cases = [...new Set(batch.items.map((entry) => entry.wanted.case.key))];
        const usage = result.usage.map((call) => ({ ...call, split: config.split, cases }));
        spent.push(...result.usage);
        if (result.kind === "limit") {
          // Items answered before the limit are stored; the rest wait for the next grade.
          const answered = batch.items.flatMap((entry, index): VerdictRecord[] => {
            const found = result.verdicts?.[index];
            return found == null
              ? []
              : [{ ...entry.wanted.verdict, value: found.value, note: found.note }];
          });
          store.commit({ records: [...answered, ...usage] });
          tally(answered);
          const hit = { check: batch.check.name, message: result.message };
          if (config.secondJudges.has(hit.check)) {
            secondJudgeLimits.set(hit.check, hit);
            continue;
          }
          limit ??= hit;
          return;
        }
        const verdicts = batch.items.map((entry, index): VerdictRecord => {
          const found = result.verdicts[index];
          return {
            ...entry.wanted.verdict,
            value: found?.value ?? unknown("the judge gave no verdict"),
            note: found?.note ?? null,
          };
        });
        store.commit({ records: [...verdicts, ...usage] });
        tally(verdicts);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(config.concurrency, queue.length) }, judgeWorker),
    );
  };
  await runBatches(batches.filter((batch) => !config.secondJudges.has(batch.check.name)));
  if (limit === null && !stop?.aborted) {
    await runBatches(batches.filter((batch) => config.secondJudges.has(batch.check.name)));
  }
  for (const { check, items } of judged.values()) {
    if (!config.secondJudges.has(check.name)) continue;
    const hit = secondJudgeLimits.get(check.name);
    updatePendingLimits(
      store,
      config.split,
      check,
      hit ? items.map((entry) => entry.wanted.key) : [],
      hit?.message,
    );
  }
  return {
    graded: counts.yes + counts.no + counts.unknown + counts.score + counts.na,
    yes: counts.yes,
    no: counts.no,
    unknown: counts.unknown,
    ...(counts.score === 0 ? {} : { scored: counts.score }),
    ...(counts.na === 0 ? {} : { notApplicable: counts.na }),
    verdicts: counts.verdicts,
    alreadyStored: counts.alreadyStored,
    measurements: counts.measurements,
    problems,
    judges,
    limit,
    ...(secondJudgeLimits.size ? { secondJudgeLimits: [...secondJudgeLimits.values()] } : {}),
    usage: usageTotals(spent),
  };
}
