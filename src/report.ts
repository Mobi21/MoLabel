import {
  atStage,
  type Case,
  type Check,
  type Config,
  checkApplies,
  OWN_MEASUREMENT,
  PRACTICE,
  type Variant,
} from "./config.ts";
import { personItemCases } from "./gold.ts";
import {
  gradedTrials,
  inSample,
  itemIdentity,
  splitContext,
  wantedVerdict,
  wantedVerdicts,
} from "./grade.ts";
import { isJudge, judgeNeeded, judgeStatus, statusText } from "./judge.ts";
import {
  isPerson,
  itemKey,
  type PersonCheck,
  personAnswers,
  pickFromSide,
  pickSlot,
  scaleShare,
} from "./person.ts";
import { discardedTrials, finishedTrials, makePlan, splitPlans, trialSlot } from "./plan.ts";
import {
  type DecisionRecord,
  type EvaluationSettings,
  evaluationHash,
  type Hash,
  hashJson,
  type Json,
  type PlanSlot,
  RECORD_VERSION,
  RUNNER_PROTOCOL,
  type VerdictValue,
} from "./records.ts";
import { pendingLimits } from "./second-judge-limits.ts";
import {
  type Bounds,
  type Decision,
  decideFrom,
  gatherEvidence,
  MAX_MISSING_PERCENT,
  MIN_EFFECTIVE_GROUPS,
  type PairedParts,
  type PairedSlot,
  pairParts,
  type SideCounts,
  sumOf,
  WEAK_EFFECTIVE_GROUPS,
  wilson,
} from "./stats.ts";
import type { Store, Stored } from "./store.ts";

export interface Rates {
  /** Expected slots for this variant and check. */
  readonly slots: number;
  /** Slots with a stored verdict. The rest have no finished trial or are not graded yet. */
  readonly graded: number;
  readonly yes: number;
  readonly no: number;
  readonly unknown: number;
  /**
   * For a check on parts: slots of this variant the check does not apply to, because the case
   * lacks the stage or the list. They have no parts, so they are counted apart from the parts
   * the row counts. Present only when there are some.
   */
  readonly slotsLeftOut?: number;
  /**
   * This variant's own outputs the check does not apply to, left out of its rates. Present only
   * when there are some. For a check on parts, these are its parts answered na. A claim leaves
   * a slot out when either variant's output is one.
   */
  readonly notApplicable?: number;
  /** Yes over yes and no. Null when every verdict is unknown or none is stored. */
  readonly passRate: number | null;
  /** Unknown over all verdicts. */
  readonly unknownShare: number | null;
  /** The pass rate if every unknown were a no. */
  readonly ifUnknownFail: number | null;
  /** The pass rate if every unknown were a yes. */
  readonly ifUnknownPass: number | null;
}

/** The three rates of a set of verdicts, and the share of them that is unknown. */
export function rates(
  values: readonly VerdictValue[],
  slots: number,
  scale: { readonly min: number; readonly max: number } | null = null,
): Rates {
  // Shares of a yes and a no, summed by the decision's compensated sum; the counts of
  // verdicts are whole numbers however the shares split.
  const yesParts: number[] = [];
  const noParts: number[] = [];
  let decided = 0;
  let unknown = 0;
  let notApplicable = 0;
  for (const value of values) {
    if (value.type === "na") {
      notApplicable += 1;
      continue;
    }
    if (value.type === "unknown") {
      unknown += 1;
      continue;
    }
    const share =
      value.type === "score" && scale !== null
        ? scaleShare(value.score, scale)
        : value.type === "same"
          ? 0.5
          : value.type === "yes"
            ? 1
            : value.type === "no"
              ? 0
              : null;
    if (share !== null) {
      decided += 1;
      yesParts.push(share);
      noParts.push(1 - share);
    }
  }
  const yes = sumOf(yesParts);
  const no = sumOf(noParts);
  const all = decided + unknown;
  const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);
  return {
    slots: slots - notApplicable,
    graded: all,
    yes,
    no,
    unknown,
    ...(notApplicable === 0 ? {} : { notApplicable }),
    passRate: share(yes, decided),
    unknownShare: share(unknown, all),
    ifUnknownFail: share(yes, all),
    ifUnknownPass: share(yes + unknown, all),
  };
}

/**
 * What a report says about one claim. "no plan": no run saved the plan the config gives, so
 * there is no fixed set of expected slots to decide on. "refused": the two variants' trials
 * did not run under the same evaluation settings. "decided": the rule ran.
 */
export type ClaimDecision =
  | { readonly state: "no plan" }
  /** Every slot of the claim's check was left out, because the check does not apply to it. */
  | { readonly state: "nothing applies"; readonly leftOut: number }
  /** The claim is measured by a person check, and people = "none" skips every person check. */
  | { readonly state: "skipped" }
  /** The claim is measured by a judge that has not passed its check, so its verdicts do not count. */
  | { readonly state: "judge not checked"; readonly status: string }
  | { readonly state: "refused"; readonly difference: string }
  | ({
      readonly state: "decided";
      /**
       * Final results stored for this check and pair of variants, across plans. A look this
       * report found but has not stored is not counted.
       */
      readonly finals: number;
      /** Whether this plan's look at the comparison is stored. Never on an interim result. */
      readonly recorded: boolean;
      /** Slots left out because the check does not apply on one side or both. Only when some are. */
      readonly leftOut?: number;
      /** For a check on parts: the parts paired across the compared slots. */
      readonly parts?: number;
    } & Decision);

interface SealedSplit {
  readonly split: string;
  readonly opened: number;
  readonly ranOpen?: number;
  readonly importedOpen?: number;
}

export interface Report {
  readonly plan: Hash;
  /** Whether a `run --go` saved this plan. */
  readonly planSaved: boolean;
  /** The split this report is of. */
  readonly split: string;
  readonly cases: { readonly included: number };
  /** Each sealed split and how many times a command opened it. Only when one is declared. */
  readonly sealed?: readonly SealedSplit[];
  /** What keeps the plan from being finished: trials to run or retry, and slots to grade. */
  readonly unfinished: {
    readonly trials: number;
    readonly ungraded: number;
    /** Parts still to grade, inside the ungraded slots of checks on parts. Only when some are. */
    readonly ungradedParts?: number;
    /** Slots of imported trials with no verdict, by source. Only when there are some. */
    readonly toImport?: readonly { readonly source: string; readonly slots: number }[];
    /** Slots of person checks that no person has answered. Zero when people = "none". */
    readonly forPerson: number;
  };
  /**
   * Trials of this plan that `molabel import` stored rather than ran, per source and variant.
   * Only when there are some.
   */
  readonly imported?: readonly {
    readonly source: string;
    readonly variant: string;
    readonly trials: number;
  }[];
  /** The plan's trials as `run` counts them. */
  readonly trialCounts: {
    readonly toRun: number;
    readonly toRetry: number;
    readonly exhausted: number;
  };
  readonly claims: {
    /** Hash of the claims this report reads. */
    readonly current: Hash;
    /** Hash of the claims in force when the first run under these settings started. */
    readonly atRunStart: Hash | null;
    readonly changed: boolean;
    readonly list: readonly {
      readonly name: string;
      readonly text: string;
      readonly measure: string;
      readonly left: string;
      readonly right: string;
      readonly improveBy: number;
      readonly regressBy: number;
      readonly decision: ClaimDecision;
    }[];
  };
  /**
   * Looks this report reached that are not stored yet, one per plan, check and pair of
   * variants however many claims read it. The command stores them under the run lock and
   * makes the report again; a report with none to store only reads.
   */
  readonly toRecord: readonly DecisionRecord[];
  readonly checks: readonly {
    readonly name: string;
    readonly stage: string;
    /** For a check on several stages, which `stage` gives as "*": the stages it reads. */
    readonly stages?: readonly string[];
    /** How a judged check's judge was checked, or null for a code check. */
    readonly judge: {
      readonly passed: boolean;
      /** Whether the check applies to any planned case, so its judge must pass its check. */
      readonly needed: boolean;
      readonly status: string;
    } | null;
    /** For a person check, how it is answered, or that it is skipped. Null otherwise. */
    readonly person: string | null;
    /** For a check on parts: its list name; its rows then count parts, not slots. */
    readonly parts?: string;
    readonly variants: readonly ({ readonly variant: string } & Rates)[];
  }[];
  /** For each pick check: how often each shown position was picked, and slots decided as the same. */
  readonly picks: readonly {
    readonly name: string;
    readonly variants: readonly string[];
    /** Slots where every shown variant wrote the same output: the same, with no person asked. */
    readonly identical: number;
    readonly positions: readonly {
      readonly label: string;
      readonly picked: number;
      readonly share: number | null;
    }[];
    readonly same: number;
    readonly cannotSay: number;
  }[];
  /**
   * For each judge whose agrees_with names a second judge: how often the two agree on the sampled
   * items of this split's finished trials MoLabel ran.
   */
  readonly secondJudges?: readonly {
    readonly first: string;
    readonly second: string;
    readonly usageLimit?: string;
    /** The share of items in the sample. */
    readonly sample: number;
    /** Items in the sample. */
    readonly sampled: number;
    /** Sampled items both judges answered yes or no. */
    readonly compared: number;
    readonly agreed: number;
    readonly interval: Bounds | null;
    readonly firstYesSecondNo: number;
    readonly firstNoSecondYes: number;
    /** Sampled items either judge answered unknown, so not compared. */
    readonly unknown: number;
    /** Sampled items either judge answered "does not apply", so not compared. */
    readonly notApplicable: number;
    /** Sampled items one judge or both have not answered yet. */
    readonly pending: number;
    /** How the second judge was checked, when it has not passed: it is not asked until it has. */
    readonly status: string | null;
  }[];
  /** For each judge with agrees_with: how often its verdict matches a person's on the same output. */
  readonly agreement: readonly {
    readonly judge: string;
    readonly person: string;
    /** Outputs both answered yes or no. */
    readonly compared: number;
    readonly agreed: number;
    readonly interval: Bounds | null;
    readonly judgeYesPersonNo: number;
    readonly judgeNoPersonYes: number;
  }[];
  readonly measurements: readonly {
    readonly name: string;
    readonly variants: readonly {
      readonly variant: string;
      readonly trials: number;
      readonly mean: number | null;
    }[];
  }[];
}

/**
 * The scale a check's scores are on: a person check's own scale, or null when it has none; for
 * a code check, 0 to 1, since a check command writes its score as a share already.
 */
function scaleOf(check: Check): { readonly min: number; readonly max: number } | null {
  return check.test.type === "person" ? check.test.scale : { min: 0, max: 1 };
}

/**
 * One verdict as the counts of a slot's side. A score on a scale counts as a share of a yes:
 * (score - min) / (max - min), so a 4 on a 1 to 5 scale is 0.75 yes and 0.25 no.
 */
function sideCounts(
  value: VerdictValue,
  scale: { readonly min: number; readonly max: number } | null,
): SideCounts {
  if (value.type === "score" && scale !== null) {
    const share = scaleShare(value.score, scale);
    return { yes: share, no: 1 - share, unknown: 0 };
  }
  if (value.type === "same") {
    return { yes: 0.5, no: 0.5, unknown: 0 };
  }
  switch (value.type) {
    case "yes":
      return { yes: 1, no: 0, unknown: 0 };
    case "no":
      return { yes: 0, no: 1, unknown: 0 };
    case "unknown":
      return { yes: 0, no: 0, unknown: 1 };
    default:
      throw new Error(
        `a ${value.type} verdict cannot measure a claim; only yes, no or unknown can`,
      );
  }
}

/** A slot's finished trial on a variant, and its verdict, or each of its parts' verdicts. */
interface Found {
  readonly trial: Stored<"trial"> | null;
  readonly case: Case;
  readonly value: VerdictValue | null;
  /** For a check on parts: each graded part's verdict, by id. */
  readonly parts?: ReadonlyMap<string, VerdictValue>;
  /** For a check on parts not fully graded: how many of its parts have no verdict yet. */
  readonly missing?: number;
  /** The keys of the stored verdicts read, so a look can tell a regrade from a repeat. */
  readonly keys?: readonly Hash[];
}

/** Stands for a slot on parts whose every part has a verdict; the parts carry the values. */
const PARTS_GRADED: VerdictValue = { type: "same" };

/** The parts a comparison can use: each part's counts, leaving out those that do not apply. */
function partCounts(
  parts: ReadonlyMap<string, VerdictValue>,
  check: Check,
): Map<string, SideCounts> {
  const counts = new Map<string, SideCounts>();
  for (const [id, value] of parts) {
    if (value.type !== "na") {
      counts.set(id, sideCounts(value, scaleOf(check)));
    }
  }
  return counts;
}

/**
 * Null when both variants' trials ran under one evaluation hash. Otherwise what differs,
 * named from the saved plans' evaluation settings where they are known. A variant declares
 * its settings, so the run command, the stages and the runner protocol are what it must not
 * change.
 */
export function evaluationDifference(
  left: { readonly variant: string; readonly evaluations: ReadonlySet<Hash> },
  right: { readonly variant: string; readonly evaluations: ReadonlySet<Hash> },
  settingsOf: (hash: Hash) => EvaluationSettings | undefined,
): string | null {
  for (const side of [left, right]) {
    if (side.evaluations.size > 1) {
      return `the trials of ${side.variant} ran under ${side.evaluations.size} different evaluation settings`;
    }
  }
  const [leftHash] = left.evaluations;
  const [rightHash] = right.evaluations;
  if (leftHash === undefined || rightHash === undefined || leftHash === rightHash) {
    return null;
  }
  const a = settingsOf(leftHash);
  const b = settingsOf(rightHash);
  const which =
    a === undefined || b === undefined
      ? `evaluation settings ${leftHash.slice(0, 12)} and ${rightHash.slice(0, 12)}`
      : JSON.stringify(a.run) !== JSON.stringify(b.run)
        ? `run command ${JSON.stringify(a.run)} against ${JSON.stringify(b.run)}`
        : JSON.stringify(a.stages) !== JSON.stringify(b.stages)
          ? `stages ${JSON.stringify(a.stages)} against ${JSON.stringify(b.stages)}`
          : `a runner protocol other than version ${RUNNER_PROTOCOL}`;
  return `${left.variant} and ${right.variant} ran under different evaluation settings: ${which}`;
}

/** Each sealed split the config declares, and how many times a command opened it. */
export function sealedSplits(
  config: Pick<Config, "splits">,
  store: Store | null,
  trials: readonly Stored<"trial">[],
): SealedSplit[] {
  const openings = store?.list("unseal") ?? [];
  const openTrials = new Map<string, number>();
  const imports = new Map<string, number>();
  for (const { record } of trials) {
    if (record.ranOpenOn === undefined) continue;
    const counts = record.source === undefined ? openTrials : imports;
    counts.set(record.ranOpenOn, (counts.get(record.ranOpenOn) ?? 0) + 1);
  }
  return [...config.splits]
    .filter(([, access]) => access === "sealed")
    .map(([split]) => ({
      split,
      ...(imports.has(split) ? { importedOpen: imports.get(split) as number } : {}),
      ...(openTrials.has(split) ? { ranOpen: openTrials.get(split) as number } : {}),
      opened: openings.filter((entry) => entry.record.split === split).length,
    }));
}

/** How a sealed split's openings read, in status and the report. */
export function openedText(entry: SealedSplit): string {
  const prior = entry.ranOpen
    ? `. ${entry.ranOpen} ${entry.ranOpen === 1 ? "trial" : "trials"} of sealed split ${entry.split} ran while it was open`
    : "";
  const imported = entry.importedOpen
    ? `. ${entry.importedOpen} ${entry.importedOpen === 1 ? "trial" : "trials"} of sealed split ${entry.split} ${entry.importedOpen === 1 ? "was" : "were"} imported while it was open`
    : "";
  return `sealed split ${entry.split} was opened ${entry.opened} ${entry.opened === 1 ? "time" : "times"}${prior}${imported}`;
}

/**
 * Pass rates per variant and check, the mean of each measurement per variant, and a decision
 * for each claim. It only reads; the final results it reaches for the first time are in
 * `toRecord`, for the command to store. It reads the config's one split: its plan, its trials
 * and its looks.
 *
 * The decision pairs slots of the plan a run saved, read from the store, so the expected slots
 * are the ones the run set out to fill. The plan used is the one the config gives now: its
 * key covers its slots, so when it is stored the stored slots are these slots.
 */
export function makeReport(config: Config, store: Store | null): Report {
  const trials = store?.list("trial") ?? [];
  const discarded = discardedTrials(store);
  const plan = makePlan(
    config,
    trials.map((entry) => entry.record),
    { discarded },
  );
  // A look belongs to its split: one on practice is never counted on another split.
  const lookSplit = config.split === PRACTICE ? undefined : config.split;
  const saved = store?.get("plan", plan.key);
  const finished = finishedTrials(trials, plan.evaluation, discarded);
  const verdicts = new Map((store?.list("verdict") ?? []).map((entry) => [entry.key, entry]));
  const cases = new Map(plan.cases.map((entry) => [entry.key, entry]));

  /** A slot's finished trial on a variant, and its verdict when it has been graded. */
  function lookup(variant: Variant, slot: PlanSlot, declared: Check): Found | null {
    // A check on several stages is read on the slot's stage as a check on that stage alone.
    const check = declared.stages === undefined ? declared : atStage(declared, slot.stage);
    const testCase = cases.get(slot.case);
    if (testCase === undefined) {
      return null;
    }
    // Whether the check applies comes from the case alone: a slot on a stage the case does not
    // have is left out whatever happened to its trials, even if they used every attempt.
    if (!checkApplies(check, testCase)) {
      return { trial: null, case: testCase, value: { type: "na" } };
    }
    const trial = finished.get(trialSlot(variant.key, slot.case, slot.n));
    if (trial === undefined) {
      return null;
    }
    if (isPerson(check) && check.test.answer === "pick") {
      return pickLookup(check, variant, slot, trial, testCase);
    }
    if (check.parts !== null) {
      // A check on parts: the slot is graded once every part has a verdict.
      const parts = new Map<string, VerdictValue>();
      const keys: Hash[] = [];
      let missing = 0;
      for (const wanted of wantedVerdicts(check, trial, testCase)) {
        const verdict = verdicts.get(wanted.key);
        if (verdict === undefined) {
          missing += 1;
        } else {
          parts.set(wanted.part?.id ?? "", verdict.record.value);
          keys.push(wanted.key);
        }
      }
      return missing > 0
        ? { trial, case: testCase, value: null, parts, missing }
        : { trial, case: testCase, value: PARTS_GRADED, parts, keys };
    }
    const wanted = wantedVerdict(check, trial, testCase);
    if (isPerson(check)) {
      const answer = answersOf(check).get(itemKey(wanted.verdict));
      return { trial, case: testCase, value: answer?.value ?? null };
    }
    const verdict = verdicts.get(wanted.key);
    return verdict === undefined
      ? { trial, case: testCase, value: null }
      : { trial, case: testCase, value: verdict.record.value, keys: [wanted.key] };
  }
  let ungradedParts = 0;
  /**
   * Slots of imported trials with no verdict, by source: grade never grades an imported trial,
   * so only an import from that source can give them. Counted apart from `ungraded`.
   */
  const toImportBySource = new Map<string, number>();
  const toImport = (trial: Stored<"trial"> | null): boolean => {
    const source = trial?.record.source;
    if (source === undefined) {
      return false;
    }
    toImportBySource.set(source, (toImportBySource.get(source) ?? 0) + 1);
    return true;
  };
  /** Each check's slots still to grade, so a claim waits only for its own check. */
  const ungradedOf = new Map<string, number>();
  const byName = new Map(config.variants.map((variant) => [variant.name, variant]));
  /** Slots of each pick check where every shown variant wrote the same output. */
  const identicalSlots = new Map<string, Set<string>>();
  /**
   * A pick slot from one variant's side. A variant the check does not show has no slot. A
   * slot waits while a shown variant has no finished trial there, and is "the same" without
   * a person when every shown variant wrote the same output.
   */
  function pickLookup(
    check: PersonCheck,
    variant: Variant,
    slot: PlanSlot,
    trial: Stored<"trial">,
    testCase: Case,
  ): { trial: Stored<"trial">; case: Case; value: VerdictValue | null } | null {
    const shown = check.test.variants ?? [];
    if (!shown.includes(variant.name)) {
      return null;
    }
    const outputOf = (entry: Stored<"trial"> | undefined): string | null =>
      entry?.record.stages.find((stage) => stage.name === check.stage)?.output ?? null;
    const own = outputOf(trial);
    if (own === null) {
      return {
        trial,
        case: testCase,
        value: { type: "unknown", reason: `the trial wrote no ${check.stage} stage` },
      };
    }
    const trials = shown.map((name) => {
      const other = byName.get(name);
      return other === undefined
        ? undefined
        : finished.get(trialSlot(other.key, slot.case, slot.n));
    });
    if (trials.some((entry) => entry === undefined)) {
      return { trial, case: testCase, value: null };
    }
    const pick = pickSlot(
      check,
      trials.map(outputOf),
      splitContext(testCase.record.split, check.test.key ? testCase.record.key : null),
    );
    if (pick.identical) {
      const seen = identicalSlots.get(check.name) ?? new Set();
      seen.add(`${slot.case} ${slot.n}`);
      identicalSlots.set(check.name, seen);
      return { trial, case: testCase, value: { type: "same" } };
    }
    const answer = answersOf(check).get(pick.item);
    return {
      trial,
      case: testCase,
      value: answer === undefined ? null : pickFromSide(own, answer),
    };
  }
  const answers = new Map<string, ReturnType<typeof personAnswers>>();
  /** The answer that counts for each item of a person check, read once per report. */
  function answersOf(check: Check): ReturnType<typeof personAnswers> {
    const found = answers.get(check.name) ?? personAnswers(store, check);
    answers.set(check.name, found);
    return found;
  }
  const skipped = (check: Check): boolean => isPerson(check) && config.people === "none";

  // A judge that has not passed its check is not asked, so its slots do not hold the plan up.
  // A judge whose check applies to no planned case judges nothing, so it needs no check.
  const judgeOf = new Map(
    config.checks.filter(isJudge).map((check) => {
      if (
        !judgeNeeded(
          check,
          config,
          trials.map((entry) => entry.record),
        )
      ) {
        return [
          check.name,
          { passed: true, needed: false, status: "judge not needed: its check applies to no case" },
        ];
      }
      const status = judgeStatus(check, store, config.split);
      return [
        check.name,
        { passed: status.state === "passed", needed: true, status: statusText(status) },
      ];
    }),
  );
  let ungraded = 0;
  const forPerson = new Map<string, number>();
  // A second judge has no rows of its own: its verdicts appear only in its agreement figure.
  const checks = config.primaryChecks.map((check) => ({
    name: check.name,
    stage: check.stage,
    ...(check.stages === undefined ? {} : { stages: check.stages }),
    judge: judgeOf.get(check.name) ?? null,
    ...(check.parts === null ? {} : { parts: check.parts }),
    person: isPerson(check)
      ? skipped(check)
        ? 'skipped, because people = "none"'
        : check.test.scale === null
          ? "answered by a person, pass or fail"
          : `answered by a person on a scale of ${check.test.scale.min} to ${check.test.scale.max}; a score counts as (score - ${check.test.scale.min}) / ${check.test.scale.max - check.test.scale.min}, from 0 to 1`
      : null,
    variants: config.variants.map((variant) => {
      const values: VerdictValue[] = [];
      let slots = 0;
      let slotsLeftOut = 0;
      for (const slot of plan.record.slots) {
        if (slot.check !== check.key || !cases.has(slot.case)) {
          continue;
        }
        const testCase = cases.get(slot.case) as Case;
        const found = lookup(variant, slot, check);
        const counted = judgeOf.get(check.name)?.passed !== false;
        if (check.parts !== null) {
          // A row on parts counts parts. A slot the check does not apply to, because its case
          // lacks the stage or the list, has no parts: it is counted apart, as a slot.
          if (found?.value?.type === "na") {
            slotsLeftOut += 1;
            continue;
          }
          slots += testCase.parts.get(check.parts)?.length ?? 0;
          if (found?.parts !== undefined) {
            for (const value of found.parts.values()) {
              values.push(value);
            }
          }
          if (found?.missing !== undefined && counted) {
            ungradedOf.set(check.name, (ungradedOf.get(check.name) ?? 0) + 1);
            if (!toImport(found.trial)) {
              ungraded += 1;
              ungradedParts += found.missing;
            }
          }
          continue;
        }
        slots += 1;
        if (found?.value === null) {
          if (isPerson(check)) {
            if (!skipped(check)) {
              forPerson.set(check.name, (forPerson.get(check.name) ?? 0) + 1);
            }
          } else if (counted) {
            ungradedOf.set(check.name, (ungradedOf.get(check.name) ?? 0) + 1);
            if (!toImport(found.trial)) {
              ungraded += 1;
            }
          }
        } else if (found !== null) {
          values.push(found.value);
        }
      }
      return {
        variant: variant.name,
        ...rates(values, slots, scaleOf(check)),
        ...(slotsLeftOut === 0 ? {} : { slotsLeftOut }),
      };
    }),
  }));
  const LABELS = "ABCDEFGHI";
  const picks = config.checks
    .filter((check): check is PersonCheck => isPerson(check) && check.test.answer === "pick")
    .map((check) => {
      const shown = check.test.variants ?? [];
      const counts = shown.map(() => 0);
      let same = 0;
      let cannotSay = 0;
      for (const item of store === null ? [] : personItemCases(config, store, check).keys()) {
        const answer = answersOf(check).get(item);
        if (answer === undefined) continue;
        if (answer.value.type === "pick" && answer.value.index < counts.length) {
          counts[answer.value.index] = (counts[answer.value.index] ?? 0) + 1;
        } else if (answer.value.type === "same") {
          same += 1;
        } else if (answer.value.type === "unknown") {
          cannotSay += 1;
        }
      }
      const picked = counts.reduce((sum, count) => sum + count, 0);
      return {
        name: check.name,
        variants: shown,
        identical: identicalSlots.get(check.name)?.size ?? 0,
        positions: counts.map((count, index) => ({
          label: LABELS[index] as string,
          picked: count,
          share: picked === 0 ? null : count / picked,
        })),
        same,
        cannotSay,
      };
    });

  // A judge against the person check it names, on every output of a finished trial that both
  // answered with yes or no. Trials sharing an output and key share both answers, so each such
  // pair is counted once.
  const agreement = config.checks.filter(isJudge).flatMap((judge) => {
    const person = config.checks.find((entry) => entry.name === judge.test.agreesWith);
    if (person === undefined || !isPerson(person)) {
      return [];
    }
    const seen = new Set<string>();
    const tally = { compared: 0, agreed: 0, judgeYesPersonNo: 0, judgeNoPersonYes: 0 };
    for (const trial of finished.values()) {
      const testCase = config.cases.find((entry) => entry.key === trial.record.case);
      if (testCase === undefined) {
        continue;
      }
      const wantedJudge = wantedVerdict(judge, trial, testCase);
      const personItem = itemKey(wantedVerdict(person, trial, testCase).verdict);
      const pair = `${wantedJudge.key} ${personItem}`;
      if (seen.has(pair)) {
        continue;
      }
      seen.add(pair);
      const said = verdicts.get(wantedJudge.key)?.record.value.type;
      const answered = answersOf(person).get(personItem)?.value.type;
      if ((said !== "yes" && said !== "no") || (answered !== "yes" && answered !== "no")) {
        continue;
      }
      tally.compared += 1;
      if (said === answered) {
        tally.agreed += 1;
      } else if (said === "yes") {
        tally.judgeYesPersonNo += 1;
      } else {
        tally.judgeNoPersonYes += 1;
      }
    }
    return [
      {
        judge: judge.name,
        person: person.name,
        ...tally,
        interval: wilson(tally.agreed, tally.compared),
      },
    ];
  });

  // A judge against its second judge, on each sampled item of a finished trial MoLabel ran. The
  // two judges answer the same items, so their verdicts pair up in order; trials sharing an
  // output share both verdicts, so each item is counted once.
  const agreementTrials = config.secondJudges.size ? gradedTrials(config, trials, discarded) : [];
  const secondJudges = config.primaryChecks.filter(isJudge).flatMap((first) => {
    const second = config.checks.find((entry) => entry.name === first.test.agreesWith);
    if (second === undefined || !isJudge(second)) {
      return [];
    }
    const seen = new Set<string>();
    const tally = {
      sampled: 0,
      compared: 0,
      agreed: 0,
      firstYesSecondNo: 0,
      firstNoSecondYes: 0,
      unknown: 0,
      notApplicable: 0,
      pending: 0,
    };
    const limits = store ? pendingLimits(store, config.split, second) : null;
    let usageLimit: string | undefined;
    for (const { trial, case: testCase } of agreementTrials) {
      const ones = wantedVerdicts(first, trial, testCase);
      const twos = wantedVerdicts(second, trial, testCase);
      ones.forEach((one, index) => {
        const two = twos[index];
        const identity = itemIdentity(one);
        if (two === undefined || seen.has(one.key) || !inSample(identity, first.test.sample)) {
          return;
        }
        seen.add(one.key);
        tally.sampled += 1;
        const a = verdicts.get(one.key)?.record.value.type;
        const b = verdicts.get(two.key)?.record.value.type;
        if (b === undefined) usageLimit ??= limits?.get(two.key);
        if (a === undefined || b === undefined) {
          tally.pending += 1;
        } else if (a === "na" || b === "na") {
          tally.notApplicable += 1;
        } else if ((a !== "yes" && a !== "no") || (b !== "yes" && b !== "no")) {
          tally.unknown += 1;
        } else {
          tally.compared += 1;
          if (a === b) {
            tally.agreed += 1;
          } else if (a === "yes") {
            tally.firstYesSecondNo += 1;
          } else {
            tally.firstNoSecondYes += 1;
          }
        }
      });
    }
    const checked = judgeOf.get(second.name);
    return [
      {
        first: first.name,
        second: second.name,
        ...(usageLimit === undefined ? {} : { usageLimit }),
        sample: first.test.sample,
        ...tally,
        interval: wilson(tally.agreed, tally.compared),
        status: checked === undefined || checked.passed ? null : checked.status,
      },
    ];
  });

  const unfinished = {
    trials: plan.trials.toRun + plan.trials.toRetry,
    ungraded,
    ...(toImportBySource.size === 0
      ? {}
      : {
          toImport: [...toImportBySource].map(([source, slots]) => ({ source, slots })),
        }),
    forPerson: [...forPerson.values()].reduce((sum, count) => sum + count, 0),
    ...(ungradedParts === 0 ? {} : { ungradedParts }),
  };

  const plans = splitPlans(config, store);
  const planKeys = new Set(plans.map((entry) => entry.key));
  const settingsOf = (hash: Hash): EvaluationSettings | undefined =>
    plans.find((entry) => evaluationHash(entry.record.evaluation) === hash)?.record.evaluation;
  const stored = (store?.list("decision") ?? [])
    .map((entry) => entry.record)
    .filter((record) => planKeys.has(record.plan));
  const toRecord: DecisionRecord[] = [];
  const variantsByName = new Map(config.variants.map((variant) => [variant.name, variant]));
  const claimDecision = (claim: Config["claims"][number]): ClaimDecision => {
    if (saved === undefined) {
      return { state: "no plan" };
    }
    const check = config.checks.find((entry) => entry.name === claim.record.measure);
    const left = variantsByName.get(claim.record.left);
    const right = variantsByName.get(claim.record.right);
    if (check === undefined || left === undefined || right === undefined) {
      throw new Error(`claim ${claim.name} names a check or variant the config does not have`);
    }
    const judge = judgeOf.get(check.name);
    if (judge !== undefined && !judge.passed) {
      return { state: "judge not checked", status: judge.status };
    }
    if (skipped(check)) {
      return { state: "skipped" };
    }
    // A claim is final once every trial has run and its own check is answered: another
    // check's grading, or a judge that has not passed, does not hold it.
    const finished =
      unfinished.trials === 0 &&
      (ungradedOf.get(check.name) ?? 0) === 0 &&
      (forPerson.get(check.name) ?? 0) === 0;
    let expected = 0;
    let leftOut = 0;
    let partsCompared = 0;
    const slots: PairedSlot[] = [];
    /** The verdicts each paired slot was read from, left then right. */
    const readKeys: (readonly Hash[])[] = [];
    const evaluations = { left: new Set<Hash>(), right: new Set<Hash>() };
    for (const slot of saved.record.slots) {
      if (slot.check !== check.key) {
        continue;
      }
      const a = lookup(left, slot, check);
      const b = lookup(right, slot, check);
      // A slot the check does not apply to on either side is left out: it is neither missing
      // nor unknown, so it is not expected at all.
      if (a?.value?.type === "na" || b?.value?.type === "na") {
        leftOut += 1;
        continue;
      }
      // A slot on parts pairs its parts by id. When none pair, it is left out the same way.
      let paired: PairedParts | null = null;
      if (
        a?.parts !== undefined &&
        b?.parts !== undefined &&
        a.missing === undefined &&
        b.missing === undefined
      ) {
        paired = pairParts(partCounts(a.parts, check), partCounts(b.parts, check));
        if (paired === null) {
          leftOut += 1;
          continue;
        }
        partsCompared += paired.parts;
      }
      expected += 1;
      if (a?.value == null || b?.value == null) {
        continue;
      }
      readKeys.push([...(a.keys ?? []), ...(b.keys ?? [])]);
      if (a.trial !== null) {
        evaluations.left.add(a.trial.record.evaluation);
      }
      if (b.trial !== null) {
        evaluations.right.add(b.trial.record.evaluation);
      }
      slots.push({
        group: a.case.record.group,
        family: slot.family,
        case: slot.case,
        n: slot.n,
        stage: slot.stage,
        check: check.key,
        left: paired?.left ?? sideCounts(a.value, scaleOf(check)),
        right: paired?.right ?? sideCounts(b.value, scaleOf(check)),
      });
    }
    // Only a finished claim can say the check applies nowhere: while trials or grading remain,
    // a slot left out now may yet be compared, so it stays interim like any other claim. Zero
    // slots to compare is "nothing applies" whether every slot was left out or the plan has
    // none, and stores no look.
    if (finished && expected === 0) {
      return { state: "nothing applies", leftOut };
    }
    const difference = evaluationDifference(
      { variant: left.name, evaluations: evaluations.left },
      { variant: right.name, evaluations: evaluations.right },
      settingsOf,
    );
    if (difference !== null) {
      return { state: "refused", difference };
    }
    // Every look at this check and ordered pair of variants counts, whatever grader or plan
    // it was made under.
    const comparison = (record: DecisionRecord): boolean =>
      record.check === check.key &&
      record.left === left.key &&
      record.right === right.key &&
      record.split === lookSplit;
    // A look is reused only when it was decided from exactly what this report read: the slot
    // values and which verdicts gave them. A rerun trial, an edited part, a regrade against
    // changed material or a corrected answer changes `read` and so makes a new look, even
    // when the values come out the same; a report that reads nothing new reuses its look.
    const read = hashJson({ expected, slots, keys: readKeys } as unknown as Json);
    const thisLook = (record: DecisionRecord): boolean =>
      record.plan === saved.key &&
      record.grader === check.graderKey &&
      record.evaluation === plan.evaluation &&
      record.read === read &&
      comparison(record);
    const look = finished ? stored.find(thisLook) : undefined;
    const pending = finished ? toRecord.find(thisLook) : undefined;
    const evidence = gatherEvidence(expected, slots);
    if (finished && look === undefined && pending === undefined) {
      toRecord.push({
        v: RECORD_VERSION,
        kind: "decision",
        plan: saved.key,
        check: check.key,
        grader: check.graderKey,
        left: left.key,
        right: right.key,
        evaluation: plan.evaluation,
        evidence,
        read,
        ...(lookSplit === undefined ? {} : { split: lookSplit }),
      });
    }
    const decision: Decision = decideFrom(evidence, {
      finished: finished,
      improveBy: claim.record.improveBy,
      regressBy: claim.record.regressBy,
    });
    return {
      state: "decided",
      finals: stored.filter(comparison).length,
      recorded: look !== undefined,
      ...decision,
      ...(leftOut === 0 ? {} : { leftOut }),
      ...(check.parts === null ? {} : { parts: partsCompared }),
    };
  };

  // The finished trials of each variant in this report's cases and repeats.
  const inScope = new Map<Hash, string>();
  for (const variant of config.variants) {
    for (const testCase of plan.cases) {
      for (let n = 1; n <= config.trials; n += 1) {
        const trial = finished.get(trialSlot(variant.key, testCase.key, n));
        if (trial !== undefined) {
          inScope.set(trial.key, variant.name);
        }
      }
    }
  }
  // Molabel's own measurements, and the project's from the stage the config names now.
  const sums = new Map<string, Map<string, { total: number; trials: number }>>();
  for (const { record } of store?.list("measurement") ?? []) {
    const variant = inScope.get(record.trial);
    const current =
      record.stage === undefined
        ? record.name.startsWith(OWN_MEASUREMENT)
        : record.stage === config.measurements;
    if (variant === undefined || !current) {
      continue;
    }
    const byVariant = sums.get(record.name) ?? new Map();
    sums.set(record.name, byVariant);
    const sum = byVariant.get(variant) ?? { total: 0, trials: 0 };
    byVariant.set(variant, { total: sum.total + record.value, trials: sum.trials + 1 });
  }
  const measurements = [...sums.keys()].sort().map((name) => ({
    name,
    variants: config.variants.map((variant) => {
      const sum = sums.get(name)?.get(variant.name);
      return {
        variant: variant.name,
        trials: sum?.trials ?? 0,
        mean: sum === undefined ? null : sum.total / sum.trials,
      };
    }),
  }));

  const firstRun = (store?.list("run") ?? []).find(
    (entry) => entry.record.evaluation === plan.evaluation && planKeys.has(entry.record.plan),
  );
  const atRunStart = firstRun?.record.claimsFile ?? null;
  const imported = new Map<string, { source: string; variant: string; trials: number }>();
  for (const trial of finished.values()) {
    const variant = inScope.get(trial.key);
    if (trial.record.source !== undefined && variant !== undefined) {
      const at = `${trial.record.source}\0${variant}`;
      const entry = imported.get(at) ?? { source: trial.record.source, variant, trials: 0 };
      imported.set(at, { ...entry, trials: entry.trials + 1 });
    }
  }
  const sealed = sealedSplits(config, store, trials);
  return {
    plan: plan.key,
    planSaved: store?.has("plan", plan.key) ?? false,
    split: config.split,
    cases: { included: plan.cases.length },
    ...(sealed.length === 0 ? {} : { sealed }),
    unfinished,
    ...(imported.size === 0 ? {} : { imported: [...imported.values()] }),
    trialCounts: {
      toRun: plan.trials.toRun,
      toRetry: plan.trials.toRetry,
      exhausted: plan.trials.exhausted,
    },
    claims: {
      current: config.claimsFile,
      atRunStart,
      changed: atRunStart !== null && atRunStart !== config.claimsFile,
      list: config.claims.map((claim) => ({
        name: claim.name,
        text: claim.record.text,
        measure: claim.record.measure,
        left: claim.record.left,
        right: claim.record.right,
        improveBy: claim.record.improveBy,
        regressBy: claim.record.regressBy,
        decision: claimDecision(claim),
      })),
    },
    toRecord,
    checks,
    picks,
    ...(secondJudges.length ? { secondJudges } : {}),
    agreement,
    measurements,
  };
}

/**
 * A count that may be a sum of shares: whole numbers as they are, others cut to two decimal
 * places. Cut, not rounded, so a sum just under its denominator never prints above it.
 */
export function count(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.floor(value * 100 + 1e-9) / 100);
}

function percent(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

function number(value: number | null): string {
  return value === null ? "-" : String(Number(value.toPrecision(4)));
}

/** Left-aligned columns, two spaces apart. */
function table(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return rows.map((row) =>
    `  ${row.map((cell, column) => cell.padEnd(widths?.[column] ?? 0)).join("  ")}`.trimEnd(),
  );
}

/** A share as signed percentage points, such as +12.5. */
function points(share: number): string {
  const rounded = (share * 100).toFixed(1);
  return share > 0 && rounded !== "0.0" ? `+${rounded}` : rounded === "-0.0" ? "0.0" : rounded;
}

type ClaimEntry = Report["claims"]["list"][number];

/** The first line of a claim: its result, and beside a "cannot tell", the reason. */
export function claimHeadline(claim: ClaimEntry, report: Report): string {
  const decision = claim.decision;
  if (decision.state === "no plan") {
    return "no decision: no run has saved this plan. molabel run --go saves it.";
  }
  if (decision.state === "refused") {
    return `refused: ${decision.difference}.`;
  }
  if (decision.state === "nothing applies") {
    return decision.leftOut === 0
      ? "cannot tell: the check applies to no planned case, so there is nothing to compare."
      : `cannot tell: the check does not apply to any of its ${decision.leftOut} slots, so there is nothing to compare.`;
  }
  if (decision.state === "skipped") {
    return 'skipped: its check is for a person, and people = "none".';
  }
  if (decision.state === "judge not checked") {
    return `cannot tell: the judge is not checked, so its verdicts do not count (${decision.status}).`;
  }
  const effective = decision.effectiveGroups.toFixed(1);
  const weak = decision.weak
    ? ` (weak: ${effective} effective groups; up to ${WEAK_EFFECTIVE_GROUPS} is weak)`
    : "";
  if (decision.result === "interim") {
    const { trials, ungraded, forPerson, toImport } = report.unfinished;
    const left = [
      trials > 0 ? `${trials} trials to run` : null,
      ungraded > 0 ? `${ungraded} slots to grade` : null,
      ...(toImport ?? []).map(
        (entry) => `${entry.slots} imported slots from ${entry.source} to import`,
      ),
      forPerson > 0 ? `${forPerson} slots for a person to answer` : null,
    ].filter((part) => part !== null);
    return `interim, no decision until the plan finishes: ${left.join(" and ")}.`;
  }
  if (decision.result === "better") {
    return `better${weak}: ${claim.left} beats ${claim.right} on ${claim.measure}.`;
  }
  if (decision.result === "worse") {
    return `worse${weak}: ${claim.left} is worse than ${claim.right} on ${claim.measure}.`;
  }
  switch (decision.reason) {
    case "incomplete": {
      const missing = decision.expected - decision.paired;
      const share = ((100 * missing) / decision.expected).toFixed(1);
      return `cannot tell: incomplete. ${missing} of ${decision.expected} slots (${share}%) lack a verdict on one variant or both, and at most ${MAX_MISSING_PERCENT}% may.`;
    }
    case "too few cases":
      return `cannot tell: too few cases. ${effective} effective groups, and ${MIN_EFFECTIVE_GROUPS} are needed.`;
    case "too many unknown verdicts": {
      const against = decision.againstUnknowns;
      return against === null
        ? "cannot tell: too many unknown verdicts. Every verdict is unknown."
        : `cannot tell: too many unknown verdicts. Counted against the result, the interval is ${points(against.low)} to ${points(against.high)} points.`;
    }
    case null: {
      const bar =
        claim.improveBy === 0 && claim.regressBy === 0
          ? "the interval includes no difference"
          : `the interval is not above ${points(claim.improveBy)} or below ${points(-claim.regressBy)} points`;
      return `cannot tell${weak}: ${bar}.`;
    }
  }
}

/** The second line of a claim: the estimate, its interval and what it rests on. */
function claimDetail(claim: ClaimEntry): string | null {
  const decision = claim.decision;
  if (decision.state !== "decided") {
    return null;
  }
  const parts: string[] = [];
  if (decision.interval !== null) {
    const { estimate, low, high } = decision.interval;
    parts.push(
      `${claim.left} minus ${claim.right}: ${points(estimate)} points, 95% interval ${points(low)} to ${points(high)}`,
    );
  }
  if (decision.paired > 0) {
    parts.push(
      `${decision.sizes.groups} groups (${decision.effectiveGroups.toFixed(1)} effective)`,
    );
  }
  if (decision.parts !== undefined) {
    parts.push(`${decision.parts} parts compared`);
  }
  if (decision.leftOut !== undefined) {
    parts.push(
      `${decision.leftOut} slots left out because the check does not apply on one side or both`,
    );
  }
  const comparison = `${claim.left} against ${claim.right} on ${claim.measure}`;
  parts.push(
    `${decision.paired} of ${decision.expected} slots paired`,
    decision.result === "interim"
      ? `${decision.finals} final results so far for ${comparison}`
      : decision.recorded
        ? `final result ${decision.finals} for ${comparison}`
        : `this final result is not recorded yet; ${decision.finals} recorded final results for ${comparison}`,
  );
  return parts.join("; ");
}

export function reportText(
  report: Report,
  config: Config,
  options: { readonly unrecorded?: string | undefined } = {},
): string {
  const lines: string[] = [];
  const short = (hash: Hash | null): string => (hash === null ? "none" : hash.slice(0, 12));
  if (report.claims.changed) {
    lines.push(
      `Claims changed since the run started: it started under claims ${short(report.claims.atRunStart)}, and this report reads claims ${short(report.claims.current)}.`,
    );
  }
  const names = config.variants.map((variant) => variant.name).join(", ");
  const ofSplit = report.split === PRACTICE ? "" : ` of split ${report.split}`;
  lines.push(
    `Plan ${short(report.plan)}: ${config.variants.length} variants (${names}), ${report.cases.included} cases${ofSplit}`,
  );
  for (const entry of report.sealed ?? []) {
    lines.push(`${openedText(entry)[0]?.toUpperCase()}${openedText(entry).slice(1)}.`);
  }
  for (const entry of report.imported ?? []) {
    lines.push(
      `Imported: ${entry.trials} trials of ${entry.variant} from ${entry.source}, graded there; MoLabel ran none of them.`,
    );
  }
  if (report.claims.atRunStart === null) {
    lines.push("No run has started under these evaluation settings. Run molabel run --go.");
  } else if (!report.planSaved) {
    lines.push("This plan is not saved yet. molabel run --go saves it.");
  }
  if (config.checks.length === 0) {
    lines.push("No checks are configured. Add a [checks.<name>] table to molabel.toml.");
  }
  if (report.claims.list.length > 0) {
    lines.push("", "Claims");
    for (const claim of report.claims.list) {
      lines.push(`  ${claim.name}: ${claimHeadline(claim, report)}`);
      const detail = claimDetail(claim);
      if (detail !== null) {
        lines.push(`    ${detail}`);
      }
    }
    lines.push(
      "  The 95% level holds for one planned look only. Each final result after the first for the same comparison is another look, and nothing corrects for it.",
    );
    if (options.unrecorded !== undefined) {
      lines.push(`  ${options.unrecorded}`);
    }
  }
  let ungraded = 0;
  let ungradedParts = 0;
  for (const check of report.checks) {
    const on =
      check.stages === undefined
        ? `on stage ${check.stage}`
        : `on stages ${check.stages.join(", ")}`;
    lines.push(
      "",
      check.parts === undefined
        ? `Check ${check.name}, ${on}`
        : `Check ${check.name}, ${on}, by part of ${check.parts}: every count in its rows is of parts, not slots`,
    );
    if (check.judge !== null) {
      lines.push(`  By a judge: ${check.judge.status}.`);
    }
    if (check.person !== null) {
      lines.push(`  By a person: ${check.person}.`);
    }
    lines.push(
      ...table([
        ["variant", "pass", "", "unknown", "if unknown fail", "if unknown pass", "graded"],
        ...check.variants.map((row) => [
          row.variant,
          `${count(row.yes)}/${row.graded - row.unknown}`,
          percent(row.passRate),
          `${row.unknown}/${row.graded} ${percent(row.unknownShare)}`,
          percent(row.ifUnknownFail),
          percent(row.ifUnknownPass),
          `${row.graded}/${row.slots}`,
        ]),
      ]),
    );
    const ownLeftOut = check.variants.filter(
      (row) => (row.notApplicable ?? 0) > 0 || (row.slotsLeftOut ?? 0) > 0,
    );
    if (check.parts !== undefined && ownLeftOut.length > 0) {
      lines.push(
        `  Each row counts the parts of that variant's own outputs. Parts answered na, left out of its row: ${check.variants
          .map((row) => `${row.variant} ${row.notApplicable ?? 0}`)
          .join(
            ", ",
          )}. Slots the check does not apply to, because the case lacks the stage or the list, have no parts and are not counted: ${check.variants
          .map((row) => `${row.variant} ${row.slotsLeftOut ?? 0}`)
          .join(
            ", ",
          )}. A claim leaves a part out when it is na on either side, and a slot when none of its parts pair.`,
      );
    } else if (ownLeftOut.length > 0) {
      lines.push(
        `  Each row counts that variant's own outputs. The check does not apply to ${check.variants
          .map((row) => `${row.notApplicable ?? 0} of ${row.variant}'s`)
          .join(
            " and ",
          )}, which its row leaves out; a claim leaves a slot out when it does not apply on one side or both. A score counts as that share of a pass.`,
      );
    }
    const notGraded = check.variants.reduce((sum, row) => sum + row.slots - row.graded, 0);
    if (check.parts === undefined) {
      ungraded += notGraded;
    } else {
      ungradedParts += notGraded;
    }
  }
  for (const pick of report.picks) {
    lines.push(
      "",
      `Pick ${pick.name}, between ${pick.variants.join(", ")}: the person picks the better output, shown in a shuffled order. In a claim, left picked counts +1, right picked -1, the same 0.`,
    );
    lines.push(
      `  Positions picked: ${pick.positions.map((position) => `${position.label} ${position.picked}${position.share === null ? "" : ` (${percent(position.share)})`}`).join(", ")}; the same ${pick.same}; cannot say ${pick.cannotSay}.`,
    );
    if (pick.identical > 0) {
      lines.push(
        `  ${pick.identical} slots had the same output on every variant and count as the same, with no person asked.`,
      );
    }
  }
  for (const entry of report.secondJudges ?? []) {
    lines.push(
      "",
      `Judge ${entry.first} against second judge ${entry.second}, on ${entry.sampled} sampled items (${percent(entry.sample)} of items); it gates nothing`,
    );
    if (entry.usageLimit !== undefined)
      lines.push(`  Second judge ${entry.second} paused at a usage limit: ${entry.usageLimit}.`);
    if (entry.status !== null) {
      lines.push(
        `  Second judge ${entry.second} is not asked until it passes its check: ${entry.status}.`,
      );
    }
    if (entry.compared === 0 || entry.interval === null) {
      lines.push("  No sampled item has both judges' yes or no yet.");
    } else {
      lines.push(
        `  Agree on ${entry.agreed} of ${entry.compared} items (${percent(entry.interval.estimate)}, 95% Wilson interval ${percent(entry.interval.low)} to ${percent(entry.interval.high)}). First yes where the second said no: ${entry.firstYesSecondNo}. First no where the second said yes: ${entry.firstNoSecondYes}.`,
      );
    }
    const left = [
      entry.unknown > 0 ? `${entry.unknown} unknown` : null,
      entry.notApplicable > 0 ? `${entry.notApplicable} not applying` : null,
      entry.pending > 0 ? `${entry.pending} not answered by both yet` : null,
    ].filter((part) => part !== null);
    if (left.length > 0) {
      lines.push(`  Left out of the comparison: ${left.join(", ")}.`);
    }
  }
  for (const entry of report.agreement) {
    lines.push("", `Judge ${entry.judge} against person check ${entry.person}`);
    if (entry.compared === 0 || entry.interval === null) {
      lines.push("  No output has both a judge's and a person's yes or no yet.");
    } else {
      lines.push(
        `  Agree on ${entry.agreed} of ${entry.compared} outputs (${percent(entry.interval.estimate)}, 95% Wilson interval ${percent(entry.interval.low)} to ${percent(entry.interval.high)}). Judge yes where the person said no: ${entry.judgeYesPersonNo}. Judge no where the person said yes: ${entry.judgeNoPersonYes}.`,
      );
    }
  }
  if (report.measurements.length > 0) {
    lines.push("", "Measurements, mean per variant (trials)");
    lines.push(
      ...table([
        ["name", ...config.variants.map((variant) => variant.name)],
        ...report.measurements.map((measurement) => [
          measurement.name,
          ...measurement.variants.map((row) => `${number(row.mean)} (${row.trials})`),
        ]),
      ]),
    );
  }
  // Slots of imported trials are counted apart: grade never grades them, only an import can.
  const imported = report.unfinished.toImport ?? [];
  const importedSlots = imported.reduce((sum, entry) => sum + entry.slots, 0);
  const toGrade = Math.max(0, ungraded - importedSlots);
  if (toGrade > 0 || ungradedParts > 0) {
    lines.push(
      "",
      `${toGrade} slots have no verdict${ungradedParts === 0 ? "" : `, and ${ungradedParts} parts`}. molabel run --go runs missing trials, and molabel grade grades them.`,
    );
  }
  for (const entry of imported) {
    lines.push(
      "",
      `${entry.slots} imported slots from ${entry.source} have no verdict. grade never grades an imported trial: molabel import a file of ${entry.source} rows to give them.`,
    );
  }
  return `${lines.join("\n")}\n`;
}
