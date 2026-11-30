import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Case,
  type Check,
  type CommandTest,
  type Config,
  OWN_MEASUREMENT,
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
  type Hash,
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
}

/**
 * The verdict record a check asks for on a trial. It names the stage's output and, for a
 * check that reads the key, the key's hash as context. Two trials with the same output and
 * the same key share the verdict, since a code check's answer depends on nothing else. A
 * trial that did not write the stage gets a verdict of its own, with the trial as context.
 */
export function wantedVerdict(check: Check, trial: Stored<"trial">, testCase: Case): Wanted {
  const output = trial.record.stages.find((stage) => stage.name === check.stage)?.output ?? null;
  const verdict: Omit<VerdictRecord, "value"> = {
    v: RECORD_VERSION,
    kind: "verdict",
    check: check.key,
    outputs: output === null ? [] : [output],
    context: output === null ? trial.key : check.test.key ? testCase.record.key : null,
    grader: check.graderKey,
    note: null,
  };
  const key = keyOf({ ...verdict, value: { type: "yes" } });
  return { check, case: testCase, output, key, verdict };
}

const unknown = (reason: string): VerdictValue => ({ type: "unknown", reason });
/** The verdict of a check on a stage its case does not have: no command runs, no judge is asked. */
const NOT_APPLICABLE: VerdictValue = { type: "na" };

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
  if (!wanted.case.stages.includes(check.stage)) {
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
  /** Set when a route reported a usage limit and grading stopped. The same command resumes. */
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
  if (!wanted.case.stages.includes(check.stage)) {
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
  return { output: content.toString("utf8"), key: check.test.key ? wanted.case.expected : null };
}

/**
 * The trials grading looks at: for each variant, case and repeat in the config, the attempt
 * that finished under the current evaluation settings and is not discarded. Held-out cases are
 * included: they have trials only if a run included them.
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
    if (testCase !== undefined && variant !== undefined && entry.record.n <= config.trials) {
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
        false,
      )
    ) {
      return {
        check: check.name,
        status: "judge not needed: its check applies to no case",
        refused: false,
      };
    }
    const status = judgeStatus(check, store);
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
  const work: { wanted: Wanted[]; measurements: MeasurementRecord[] }[] = [];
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
    for (const check of config.checks) {
      // A person answers a person check in molabel review; grade never does.
      if (refused.has(check.name) || check.test.type === "person") {
        continue;
      }
      const verdict = wantedVerdict(check, trial, testCase);
      if (store.has("verdict", verdict.key)) {
        counts.alreadyStored += 1;
      } else {
        const sharing = queued.get(verdict.key);
        queued.set(verdict.key, (sharing ?? 0) + 1);
        if (sharing === undefined && isJudge(check)) {
          const item = judgeItem(verdict, store);
          if ("type" in item) {
            immediate.push({ ...verdict.verdict, value: item });
          } else {
            const entry = judged.get(check.name) ?? { check, items: [] };
            judged.set(check.name, entry);
            entry.items.push({ wanted: verdict, item });
          }
        } else if (sharing === undefined) {
          wanted.push(verdict);
        }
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
    if (wanted.length > 0 || measurements.length > 0) {
      work.push({ wanted, measurements });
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
    for (let start = 0; start < items.length; start += check.test.batch) {
      batches.push({ check, items: items.slice(start, start + check.test.batch) });
    }
  }
  const spent: UsageRecord[] = [];
  let limit: GradeSummary["limit"] = null;
  let nextBatch = 0;
  const judgeWorker = async (): Promise<void> => {
    for (let batch = batches[nextBatch++]; batch !== undefined; batch = batches[nextBatch++]) {
      if (stop?.aborted || limit !== null) {
        return;
      }
      const result = await askJudge(
        batch.check,
        batch.items.map((entry) => entry.item),
        routes,
        stop,
      );
      if (result.kind === "stopped") {
        return;
      }
      spent.push(...result.usage);
      if (result.kind === "limit") {
        store.commit({ records: result.usage });
        limit ??= { check: batch.check.name, message: result.message };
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
      store.commit({ records: [...verdicts, ...result.usage] });
      tally(verdicts);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(config.concurrency, batches.length) }, judgeWorker),
  );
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
    usage: usageTotals(spent),
  };
}
