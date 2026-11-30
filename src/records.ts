import { createHash } from "node:crypto";
import type { Evidence } from "./stats.ts";

/** Bumped when a shape changes. A later version may add fields, and old records must still load. */
export const RECORD_VERSION = 1;

export type Hash = string;
export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

/**
 * One input to the system under test. Editing a case's input, key, family, group, stages or
 * split makes a new record, so results from the old version are never mistaken for the new.
 */
export interface CaseRecord {
  readonly v: number;
  readonly kind: "case";
  readonly id: string;
  /** Related cases are averaged together before variants are compared. */
  readonly family: string;
  /** Families that are not independent of each other share a group. */
  readonly group: string;
  /**
   * The split the case belongs to, such as "test". Absent for a case in the practice split,
   * and then left out of the key.
   */
  readonly split?: string;
  readonly input: Hash;
  /** The expected answer. Stored apart from the input and never given to the run command. */
  readonly key: Hash | null;
  /**
   * The declared stages this case has, when it has only some of them. Absent when it has every
   * stage, and then left out of the key; set, it is part of the key, so editing it makes a new
   * case whose trials run again.
   */
  readonly stages?: readonly string[];
}

/** One version of the system under test: the settings it runs with, in the files it runs on. */
export interface VariantRecord {
  readonly v: number;
  readonly kind: "variant";
  readonly name: string;
  readonly settings: Json;
  /**
   * The git tree of the files it runs on: a ref's tree, or the working tree's as edited, with
   * its untracked files and listed inputs. Null when the project is not in a git repository.
   */
  readonly tree: Hash | null;
}

/**
 * Something the system produced. With a parent and a locator it is a part of another output.
 * An imported trial's output has no parent: its content says MoLabel holds no output, and its
 * locator names the variant, case, repeat and stage it stands in for.
 */
export interface OutputRecord {
  readonly v: number;
  readonly kind: "output";
  readonly content: Hash;
  readonly parent: Hash | null;
  readonly locator: string | null;
}

export type TrialStatus = "complete" | "partial" | "failed";

export interface TrialStage {
  readonly name: string;
  readonly output: Hash;
}

/** One variant working one case once. */
export interface TrialRecord {
  readonly v: number;
  readonly kind: "trial";
  /** Named split open when this trial ran or was imported, retained if the project later seals it. */
  readonly ranOpenOn?: string;
  readonly variant: Hash;
  /** Key of the case record, so a trial belongs to one version of its case. */
  readonly case: Hash;
  /** Which repeat of the case this is. Repeats measure run-to-run noise. */
  readonly n: number;
  /** Counts up when a failed trial is retried. The failed attempt stays stored. */
  readonly attempt: number;
  readonly status: TrialStatus;
  readonly stages: readonly TrialStage[];
  /** Hash of the settings both variants in a comparison must share. */
  readonly evaluation: Hash;
  /** Why the trial is partial or failed. */
  readonly reason: string | null;
  /**
   * For a trial `molabel import` stored: the source its verdicts were graded in. MoLabel ran
   * nothing for it, so its outputs hold a line saying so, not what the system wrote. Absent on
   * every trial MoLabel ran, and then left out of the key.
   */
  readonly source?: string;
}

export type CheckBy = "code" | "judge" | "person";
export type CheckAnswer = "pass_fail" | "scale" | "pick";

/** One question asked of an output. */
export interface CheckRecord {
  readonly v: number;
  readonly kind: "check";
  readonly name: string;
  readonly by: CheckBy;
  readonly answer: CheckAnswer;
  readonly ask: string;
  readonly scale: { readonly min: number; readonly max: number } | null;
}

/** Whoever answers a check: code at a version, a model with a prompt, or a person. */
export interface GraderRecord {
  readonly v: number;
  readonly kind: "grader";
  readonly by: CheckBy;
  readonly identity: Json;
}

export type VerdictValue =
  | { readonly type: "yes" }
  | { readonly type: "no" }
  | { readonly type: "unknown"; readonly reason: string }
  | { readonly type: "score"; readonly score: number }
  | { readonly type: "pick"; readonly index: number }
  /** A pick where the outputs shown are equally good, or identical. */
  | { readonly type: "same" }
  /** The check does not apply to this output, so a comparison leaves its slot out. */
  | { readonly type: "na" };

/** One grader's answer to one check about one or more outputs. */
export interface VerdictRecord {
  readonly v: number;
  readonly kind: "verdict";
  /** Case that supplied the grading item. Provenance is separate from item identity. */
  readonly case?: Hash;
  readonly check: Hash;
  /** In the order they were shown. More than one for a comparison. */
  readonly outputs: readonly Hash[];
  /** Hash of everything else the grader was shown. */
  readonly context: Hash | null;
  readonly grader: Hash;
  readonly value: VerdictValue;
  readonly note: string | null;
  /**
   * A person's later answer to the same item: 2 for the first correction, and so on. The key
   * leaves out the value, so a correction needs a key of its own; the highest revision is the
   * one read. Absent on every other verdict and on a person's first answer, and then left out
   * of the key.
   */
  readonly revision?: number;
  /**
   * For a check on parts: the id of the part this verdict answers. Part of the key only when
   * set, so a verdict on a whole output keeps exactly its key. The part's data is in `context`.
   */
  readonly part?: string;
  /**
   * For a check on several stages: the stage this verdict answers. Two stages can write the
   * same bytes, and the check may answer them differently, so the stage is part of the key.
   * Absent on a check on one stage, and then left out of the key.
   */
  readonly stage?: string;
}

/** A named number for one trial that no grader produced, such as cost or time. */
export interface MeasurementRecord {
  readonly v: number;
  readonly kind: "measurement";
  readonly trial: Hash;
  readonly name: string;
  readonly value: number;
  /**
   * The stage a project measurement was read from. Absent on molabel's own measurements, so
   * their keys name only the trial and the measurement.
   */
  readonly stage?: string;
}

/** A sentence that names one measure and two variants. */
export interface ClaimRecord {
  readonly v: number;
  readonly kind: "claim";
  readonly text: string;
  readonly measure: string;
  readonly left: string;
  readonly right: string;
  /** How much better counts as an improvement. */
  readonly improveBy: number;
  /** How much worse counts as a regression. */
  readonly regressBy: number;
  /** Hash of the claims file this claim came from, fixed before a run starts. */
  readonly claimsFile: Hash;
}

/**
 * What two variants in a comparison must share. A plan stores all of it. Only `run` and
 * `stages` go into `TrialRecord.evaluation`, with the runner protocol: see `evaluationHash`.
 * `run` is the command as written, with `{project}` unreplaced, so a variant that runs in
 * another checkout shares it.
 */
export type EvaluationSettings = {
  readonly run: readonly string[];
  readonly stages: readonly string[];
  /** Sorted case keys of this plan's split. */
  readonly cases: readonly Hash[];
  /** Keys of the check records. Empty until checks exist. */
  readonly checks: readonly Hash[];
};

/** One place a comparison expects a result: the same slot on each variant is paired. */
export type PlanSlot = {
  readonly family: string;
  /** Key of the case record. */
  readonly case: Hash;
  readonly n: number;
  readonly stage: string;
  /** Key of the check record, or null when no checks are configured. */
  readonly check: Hash | null;
};

/**
 * What a run set out to do, saved when it starts. Running the same config again gives the
 * same plan and so the same key, which is how a resume leaves it unchanged.
 */
export interface PlanRecord {
  readonly v: number;
  readonly kind: "plan";
  readonly split?: string;
  readonly evaluation: EvaluationSettings;
  /** Keys of the variant records, in config order. */
  readonly variants: readonly Hash[];
  readonly slots: readonly PlanSlot[];
}

/**
 * One `run --go` that started: the plan it set out to do, the evaluation hash its trials run
 * under, and the hash of the claims in force. The earliest run under an evaluation hash fixes
 * the claims that results under it are read against.
 */
export interface RunRecord {
  readonly v: number;
  readonly kind: "run";
  readonly plan: Hash;
  readonly evaluation: Hash;
  readonly claimsFile: Hash;
}

/**
 * One look: the evidence a finished plan gave one comparison, which is a check and an ordered
 * pair of variants, from what the report read. Every claim on the comparison reads the same
 * look, and the first report that reaches it stores it; it is reused only while the report
 * would read exactly the same again. It holds no claim's outcome: each claim decides from `evidence` with its own
 * `improve_by` and `regress_by`. Later reports count these records to say how many final
 * results a comparison has had.
 */
export interface DecisionRecord {
  readonly v: number;
  readonly kind: "decision";
  readonly plan: Hash;
  /**
   * The split the plan is of, when it is not practice, so looks are counted per split. Part of
   * the key when set.
   */
  readonly split?: string;
  /** Key of the check the comparison is measured by. */
  readonly check: Hash;
  /**
   * Key of the grader whose verdicts were read. A changed grader, such as a new version of
   * the check code, answers again, so its look is a new one and is not read from the old.
   */
  readonly grader: Hash;
  /** Keys of the left and right variant records. */
  readonly left: Hash;
  readonly right: Hash;
  /**
   * The trial evaluation hash the look's trials ran under, so trials rerun under a new runner
   * protocol make a new look.
   */
  readonly evaluation: Hash;
  /**
   * The slot counts, the group sizes, whether every verdict is unknown, and the estimate and
   * 95% interval of left minus right as a share: with unknowns as 0.5, and counted against
   * "better" and against "worse".
   */
  readonly evidence: Evidence;
  /**
   * A hash of what the evidence was gathered from: every paired slot's values and the number
   * of slots expected. A look is reused only when the report would decide from exactly this
   * again; anything that changes what was read, such as a discarded and rerun trial, an
   * edited part or a corrected answer, makes a new look.
   */
  readonly read: Hash;
}

/**
 * A trial that must not count, such as one that ran while the working tree changed under it.
 * The store is append-only, so the trial stays stored and this record sets it aside: it is
 * never graded, reported or reused, and a rerun of its slot takes the next attempt number.
 */
export interface DiscardRecord {
  readonly v: number;
  readonly kind: "discard";
  /** Key of the trial set aside. */
  readonly trial: Hash;
  readonly reason: string;
}

/**
 * One judge check: a judge's answers to a project's known-answer items, and whether they met
 * the pass rule. Keyed by the judge's grader, the items file and the rule, so a changed judge,
 * item or rule needs a check of its own.
 */
export interface CalibrationRecord {
  readonly v: number;
  readonly kind: "calibration";
  readonly split?: string;
  readonly grader: Hash;
  /** Hash of the known-answer items file as read. */
  readonly known: Hash;
  /** The pass rule: at least `minPerAnswer` items of each answer, and `share` right in each. */
  readonly rule: { readonly share: number; readonly minPerAnswer: number };
  /** Items whose right answer is yes, and how many the judge got right; the same for no. */
  readonly yes: { readonly items: number; readonly right: number };
  readonly no: { readonly items: number; readonly right: number };
  readonly passed: boolean;
}

/**
 * One call to a judge's route and what it used, as the route reports it: null where it does
 * not.
 */
export interface UsageRecord {
  readonly v: number;
  readonly kind: "usage";
  readonly split?: string;
  readonly cases?: readonly Hash[];
  readonly grader: Hash;
  /** Hash of the prompt sent. */
  readonly prompt: Hash;
  /** When the call ended, so the same prompt sent twice is two calls. */
  readonly at: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costUsd: number | null;
  readonly seconds: number;
  /**
   * Which call of its process this was, so two calls with the same prompt ending in the same
   * millisecond are two records. Part of the key when set.
   */
  readonly call?: number;
}

/**
 * One opening of a sealed split: a command run with `--split <name> --unseal`, and when. Each
 * opening is a look at a set kept for a final check, so status and the report count them.
 */
export interface UnsealRecord {
  readonly v: number;
  readonly kind: "unseal";
  readonly id?: string;
  readonly split: string;
  /** The command that opened it, such as "report". */
  readonly command: string;
  readonly at: string;
}

/**
 * One `molabel review` session: who reviewed and the seed its queue was shuffled with, so the
 * order shown can be replayed.
 */
export interface ReviewRecord {
  readonly v: number;
  readonly kind: "review";
  readonly split?: string;
  readonly cases?: readonly Hash[];
  readonly reviewer: string;
  readonly seed: number;
  /** Keys of the person checks the queue held. */
  readonly checks: readonly Hash[];
  readonly at: string;
}

export type AnyRecord =
  | CaseRecord
  | VariantRecord
  | OutputRecord
  | TrialRecord
  | CheckRecord
  | GraderRecord
  | VerdictRecord
  | MeasurementRecord
  | ClaimRecord
  | PlanRecord
  | RunRecord
  | DecisionRecord
  | DiscardRecord
  | CalibrationRecord
  | UsageRecord
  | ReviewRecord
  | UnsealRecord;

export type RecordKind = AnyRecord["kind"];
export type RecordOf<K extends RecordKind> = Extract<AnyRecord, { kind: K }>;

export const RECORD_KINDS: readonly RecordKind[] = [
  "case",
  "variant",
  "output",
  "trial",
  "check",
  "grader",
  "verdict",
  "measurement",
  "claim",
  "plan",
  "run",
  "decision",
  "discard",
  "calibration",
  "usage",
  "review",
  "unseal",
];

/** JSON with object keys sorted, so equal values always give equal text. */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const object = value as { readonly [key: string]: Json };
  const entries = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key] as Json)}`);
  return `{${entries.join(",")}}`;
}

export function hashText(text: string | Uint8Array): Hash {
  return createHash("sha256").update(text).digest("hex");
}

export function hashJson(value: Json): Hash {
  return hashText(canonicalJson(value));
}

/**
 * The part of a record that names it. Two records with the same identity are the same
 * record: the second write is ignored. Results such as a verdict's value are left out,
 * so one grader gives one answer per check, output and context.
 */
function identityOf(record: AnyRecord): Json {
  switch (record.kind) {
    case "case": {
      const identity = {
        id: record.id,
        family: record.family,
        group: record.group,
        input: record.input,
        key: record.key,
      };
      const staged =
        record.stages === undefined ? identity : { ...identity, stages: [...record.stages] };
      return record.split === undefined ? staged : { ...staged, split: record.split };
    }
    case "variant":
      return { settings: record.settings, tree: record.tree };
    case "output":
      return { content: record.content, parent: record.parent, locator: record.locator };
    case "trial": {
      const trial = {
        variant: record.variant,
        case: record.case,
        n: record.n,
        attempt: record.attempt,
        evaluation: record.evaluation,
      };
      return record.source === undefined ? trial : { ...trial, source: record.source };
    }
    case "check":
      return {
        name: record.name,
        by: record.by,
        answer: record.answer,
        ask: record.ask,
        scale: record.scale,
      };
    case "grader":
      return { by: record.by, identity: record.identity };
    case "verdict": {
      const item = {
        check: record.check,
        outputs: record.outputs,
        context: record.context,
        grader: record.grader,
      };
      const revised = record.revision === undefined ? item : { ...item, revision: record.revision };
      const parted = record.part === undefined ? revised : { ...revised, part: record.part };
      return record.stage === undefined ? parted : { ...parted, stage: record.stage };
    }
    case "measurement":
      // molabel's own measurements have no stage, and their identity leaves it out.
      return record.stage === undefined
        ? { trial: record.trial, name: record.name }
        : { trial: record.trial, name: record.name, stage: record.stage };
    case "claim":
      return {
        text: record.text,
        measure: record.measure,
        left: record.left,
        right: record.right,
        improveBy: record.improveBy,
        regressBy: record.regressBy,
        claimsFile: record.claimsFile,
      };
    case "plan": {
      const plan = {
        ...(record.split === undefined ? {} : { split: record.split }),
        evaluation: record.evaluation,
        variants: record.variants,
        slots: record.slots,
      };
      return plan;
    }
    case "run":
      return { plan: record.plan, evaluation: record.evaluation, claimsFile: record.claimsFile };
    case "decision": {
      // The evidence is left out: it follows from what was read.
      return {
        plan: record.plan,
        check: record.check,
        grader: record.grader,
        left: record.left,
        right: record.right,
        evaluation: record.evaluation,
        read: record.read,
        ...(record.split === undefined ? {} : { split: record.split }),
      };
    }
    case "discard":
      return { trial: record.trial };
    case "calibration":
      return { grader: record.grader, known: record.known, rule: record.rule };
    case "usage":
      return record.call === undefined
        ? { grader: record.grader, prompt: record.prompt, at: record.at }
        : { grader: record.grader, prompt: record.prompt, at: record.at, call: record.call };
    case "review":
      return { reviewer: record.reviewer, seed: record.seed, checks: record.checks, at: record.at };
    case "unseal":
      return {
        split: record.split,
        command: record.command,
        at: record.at,
        ...(record.id === undefined ? {} : { id: record.id }),
      };
  }
}

/**
 * How molabel calls the run command: the trial folder, the environment, the stage files and
 * how a trial ends. Bump it when any of these changes, so trials stored before stop counting.
 */
export const RUNNER_PROTOCOL = 1;

/**
 * The hash stored on each trial as `evaluation`. It covers only what changes how a trial
 * runs: the runner protocol, the command and the stages. The cases and checks are left out,
 * because a trial already names its own case and a check only grades. So adding a case runs
 * that case alone, and adding or rewording a check reruns nothing.
 */
export function evaluationHash(settings: EvaluationSettings): Hash {
  return hashJson({ protocol: RUNNER_PROTOCOL, run: settings.run, stages: settings.stages });
}

export function keyOf(record: AnyRecord): Hash {
  return hashJson({ kind: record.kind, identity: identityOf(record) });
}
