import {
  atStage,
  type Case,
  type Check,
  type Config,
  checkApplies,
  splitOf,
  trialExposure,
  type Variant,
} from "./config.ts";
import { importedGrader, type Wanted, wantedVerdicts } from "./grade.ts";
import { isPerson } from "./person.ts";
import { discardedTrials, makePlan, trialSlot } from "./plan.ts";
import {
  type AnyRecord,
  evaluationHash,
  type Hash,
  hashText,
  keyOf,
  type OutputRecord,
  RECORD_VERSION,
  type RunRecord,
  type TrialRecord,
  type VerdictRecord,
  type VerdictValue,
} from "./records.ts";
import type { Store } from "./store.ts";
import { LineError } from "./toml.ts";

/**
 * One row of an import file, one JSON object per line: a verdict some other harness graded,
 * on the output one variant wrote for one repeat of one case.
 *
 *   {"source": "lab-run-7", "case": "c01", "variant": "agent", "repeat": 1,
 *    "stage": "answer", "check": "covers", "part": "p3", "value": "yes", "reason": "..."}
 *
 * `part` is required for a check on parts and refused otherwise. `value` is "yes", "no",
 * "unknown", "na" or a number from 0 to 1. `reason` is optional: an unknown verdict's reason,
 * or else the verdict's note.
 */
export interface ImportRow {
  readonly source: string;
  readonly case: string;
  readonly variant: string;
  readonly repeat: number;
  readonly stage: string;
  readonly check: string;
  readonly part?: string;
  readonly value: "yes" | "no" | "unknown" | "na" | number;
  readonly reason?: string;
}

export interface ImportSummary {
  readonly rows: number;
  /** Imported trials and verdicts this import stored; 0 and 0 when the file was imported before. */
  readonly stored: { readonly trials: number; readonly verdicts: number };
  /** Each source the file names, with the slots it fills. */
  readonly sources: readonly { readonly source: string; readonly trials: number }[];
}

const FIELDS = new Set([
  "source",
  "case",
  "variant",
  "repeat",
  "stage",
  "check",
  "part",
  "value",
  "reason",
]);

/**
 * The text every output of a source's imported trials holds in place of what the system
 * wrote. One text per source, so an import writes one content file; each output's `locator`
 * names its slot, which keeps the outputs, and so their verdicts, apart.
 */
export function importedOutputText(source: string): string {
  return `Imported from ${source}: MoLabel ran nothing for this trial and holds no output for it.\n`;
}

interface Slot {
  readonly line: number;
  readonly source: string;
  readonly variant: Variant;
  readonly case: Case;
  readonly n: number;
  readonly trial: TrialRecord;
  readonly trialKey: Hash;
  readonly outputs: readonly { readonly record: OutputRecord; readonly text: string }[];
}

/**
 * Reads an import file against the config and stores its verdicts, or refuses the whole file
 * with the first line at fault and stores nothing. Each slot, a variant's repeat of a case,
 * is filled by import or by `run --go`, never both, and by one source. Every verdict the
 * config's checks ask of an imported trial must be in the file or stored by an earlier
 * import, since nothing else grades an imported trial.
 */
export function importVerdicts(
  config: Config,
  store: Store,
  file: string,
  text: string,
): ImportSummary {
  const fail = (line: number | null, detail: string): never => {
    throw new LineError(file, line, detail);
  };
  const cases = new Map(config.cases.map((entry) => [entry.record.id, entry]));
  const variants = new Map(config.variants.map((variant) => [variant.name, variant]));
  const checks = new Map(config.checks.map((check) => [check.name, check]));
  const evaluation = evaluationHash(config.evaluation);
  const discarded = discardedTrials(store);
  const storedTrials = store.list("trial").filter((entry) => !discarded.has(entry.key));
  // A slot is a variant's repeat of a case under one trial evaluation, as for a run trial: a
  // trial run under other evaluation settings does not hold the slot.
  const bySlot = new Map<string, TrialRecord[]>();
  for (const entry of storedTrials) {
    if (entry.record.evaluation !== evaluation) {
      continue;
    }
    const key = trialSlot(entry.record.variant, entry.record.case, entry.record.n);
    bySlot.set(key, [...(bySlot.get(key) ?? []), entry.record]);
  }

  // Every verdict stored before, read once, and each slot's wanted verdicts, worked out once.
  const before = new Map(store.list("verdict").map((entry) => [entry.key, entry.record]));
  const wantedCache = new Map<string, Wanted[]>();
  const wantedOf = (check: Check, slot: Slot): Wanted[] => {
    const at = `${slot.trialKey} ${check.key} ${check.stage}`;
    let found = wantedCache.get(at);
    if (found === undefined) {
      found = wantedVerdicts(check, { key: slot.trialKey, seq: 0, record: slot.trial }, slot.case);
      wantedCache.set(at, found);
    }
    return found;
  };
  const slots = new Map<string, Slot>();
  const verdicts = new Map<Hash, { line: number; record: VerdictRecord }>();
  const lines = text.split("\n");
  let rows = 0;
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    if (raw.trim() === "") {
      continue;
    }
    rows += 1;
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      fail(line, "is not a JSON object");
    }
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      fail(line, "is not a JSON object");
    }
    const fields = row as Record<string, unknown>;
    for (const name of Object.keys(fields)) {
      if (!FIELDS.has(name)) {
        fail(line, `has a field ${JSON.stringify(name)}, which an import row does not take`);
      }
    }
    const text = (name: string): string => {
      const value = fields[name];
      if (typeof value !== "string" || value === "") {
        fail(line, `needs "${name}" as a non-empty string`);
      }
      return value as string;
    };
    const source = text("source");
    const caseId = text("case");
    // A row is placed in the split the import names, never in another: a case of another
    // split is refused, so a file cannot fill a sealed split by accident.
    const elsewhere = config.allCases.find((entry) => entry.record.id === caseId);
    const testCase =
      cases.get(caseId) ??
      fail(
        line,
        elsewhere === undefined
          ? `names case ${caseId}, which the cases file does not have`
          : `names case ${caseId}, which is in split ${splitOf(elsewhere)}: import it with --split ${splitOf(elsewhere)}`,
      );
    const variantName = text("variant");
    const variant =
      variants.get(variantName) ??
      fail(line, `names variant ${variantName}, which molabel.toml does not have`);
    const n = fields.repeat;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > config.trials) {
      fail(line, `needs "repeat" as a whole number from 1 to ${config.trials}, the trials setting`);
    }
    const repeat = n as number;
    const stage = text("stage");
    if (!testCase.stages.includes(stage)) {
      fail(line, `names stage ${stage}, which case ${caseId} does not have`);
    }
    const checkName = text("check");
    const declared =
      checks.get(checkName) ??
      fail(line, `names check ${checkName}, which molabel.toml does not have`);
    if (
      declared.stages === undefined ? declared.stage !== stage : !declared.stages.includes(stage)
    ) {
      fail(
        line,
        `names check ${checkName} on stage ${stage}, but the check reads ${declared.stages === undefined ? `stage ${declared.stage}` : `stages ${declared.stages.join(", ")}`}`,
      );
    }
    // A row of a check on several stages is a verdict of the check on its own stage.
    const check = declared.stages === undefined ? declared : atStage(declared, stage);
    if (isPerson(check)) {
      fail(
        line,
        `names check ${checkName}, which a person answers: review answers are not imported`,
      );
    }
    const part = fields.part;
    if (check.parts === null && part !== undefined) {
      fail(line, `has a "part", and check ${checkName} grades whole outputs`);
    }
    if (check.parts !== null && (typeof part !== "string" || part === "")) {
      fail(line, `needs "part", since check ${checkName} grades parts of ${check.parts}`);
    }
    const reason = fields.reason;
    if (reason !== undefined && typeof reason !== "string") {
      fail(line, `needs "reason" as a string when it is given`);
    }
    const value =
      parseValue(fields.value, (reason as string | undefined) ?? null) ??
      fail(line, `needs "value" as "yes", "no", "unknown", "na" or a number from 0 to 1`);

    const slotKey = trialSlot(variant.key, testCase.key, repeat);
    let slot = slots.get(slotKey);
    if (slot === undefined) {
      for (const stored of bySlot.get(slotKey) ?? []) {
        if (stored.source === undefined) {
          fail(
            line,
            `names ${variantName} on case ${caseId}, repeat ${repeat}, which has a trial MoLabel ran; a slot is filled by run or by import, never both`,
          );
        }
        if (stored.source !== source) {
          fail(
            line,
            `names ${variantName} on case ${caseId}, repeat ${repeat}, which was imported from ${stored.source}, not ${source}`,
          );
        }
      }
      slot = makeSlot(line, source, variant, testCase, repeat, evaluation, config);
      slots.set(slotKey, slot);
    } else if (slot.source !== source) {
      fail(
        line,
        `names ${variantName} on case ${caseId}, repeat ${repeat} from ${source}, and line ${slot.line} names it from ${slot.source}`,
      );
    }
    const wanted = wantedOf(check, slot).find(
      (entry) => (entry.part?.id ?? undefined) === (part as string | undefined),
    );
    if (wanted === undefined) {
      fail(
        line,
        check.parts === null
          ? `names check ${checkName}, which does not apply to case ${caseId}`
          : `names part ${String(part)}, which case ${caseId} does not have in ${check.parts}`,
      );
    }
    const record: VerdictRecord = {
      ...(wanted as Wanted).verdict,
      value,
      note: value.type === "unknown" ? null : ((reason as string | undefined) ?? null),
    };
    const key = (wanted as Wanted).key;
    const earlier = verdicts.get(key);
    if (earlier !== undefined && !sameVerdict(earlier.record, record)) {
      fail(line, `disagrees with line ${earlier.line} about the same verdict`);
    }
    const stored = before.get(key);
    if (stored !== undefined && !sameVerdict(stored, record)) {
      fail(
        line,
        `disagrees with the verdict an earlier import stored for ${variantName} on case ${caseId}, repeat ${repeat}, check ${checkName}${part === undefined ? "" : `, part ${String(part)}`}`,
      );
    }
    verdicts.set(key, { line, record });
  }
  if (rows === 0) {
    fail(null, "has no rows");
  }

  // Nothing grades an imported trial but its import, so each must have every verdict asked of it.
  for (const slot of slots.values()) {
    for (const check of config.primaryChecks) {
      if (!checkApplies(check, slot.case)) {
        continue;
      }
      if (isPerson(check)) {
        // A pick shows only the variants it names, so it needs nothing of another variant.
        const shown = check.test.variants;
        if (config.people === "none" || (shown !== null && !shown.includes(slot.variant.name))) {
          continue;
        }
        // A person would have nothing to look at: an imported trial holds no output.
        fail(
          slot.line,
          `starts ${slot.variant.name} on case ${slot.case.record.id}, repeat ${slot.n}, which person check ${check.name} needs a person to answer; an imported trial holds no output to show, so a project with a person check on a case cannot import it`,
        );
      }
      for (const wanted of wantedOf(check, slot)) {
        if (!verdicts.has(wanted.key) && !before.has(wanted.key)) {
          fail(
            slot.line,
            `starts ${slot.variant.name} on case ${slot.case.record.id}, repeat ${slot.n}, but no row gives check ${check.name}${wanted.part === null ? "" : `, part ${wanted.part.id}`}; an imported trial needs every verdict its checks ask for`,
          );
        }
      }
    }
  }

  const allTrials = [
    ...storedTrials.map((entry) => entry.record),
    ...[...slots.values()].map((slot) => slot.trial),
  ];
  // What run --go stores when it starts: the cases, variants and claims, and the plan of the
  // split with its run record.
  const plans = [makePlan(config, allTrials, { discarded })];
  const contents: string[] = [];
  for (const entry of config.cases) {
    contents.push(entry.input);
    if (entry.expected !== null) {
      contents.push(entry.expected);
    }
  }
  const sources = new Map<string, number>();
  const texts = new Set<string>();
  const records: AnyRecord[] = [
    ...config.cases.map((entry) => entry.record),
    ...config.variants.map((variant) => variant.record),
    ...config.claims.map((claim) => claim.record),
    // The check records the imported verdicts name; their graders are the imported ones below.
    ...config.checks.map((check) => check.record),
  ];
  for (const plan of plans) {
    records.push(plan.record, {
      v: RECORD_VERSION,
      kind: "run",
      plan: plan.key,
      evaluation: plan.evaluation,
      claimsFile: config.claimsFile,
    } satisfies RunRecord);
  }
  const graders = new Map<Hash, AnyRecord>();
  for (const slot of slots.values()) {
    sources.set(slot.source, (sources.get(slot.source) ?? 0) + 1);
    for (const output of slot.outputs) {
      texts.add(output.text);
      records.push(output.record);
    }
    records.push(slot.trial);
    for (const check of config.checks) {
      const grader = importedGrader(slot.source, check);
      graders.set(keyOf(grader), grader);
    }
  }
  // One grader per source and check, and one text per source: both grow with the file.
  for (const grader of graders.values()) {
    records.push(grader);
  }
  for (const text of texts) {
    contents.push(text);
  }
  const newTrials = [...slots.values()].filter((slot) => !store.has("trial", slot.trialKey)).length;
  const newVerdicts = [...verdicts.keys()].filter((key) => !before.has(key)).length;
  for (const entry of verdicts.values()) {
    records.push(entry.record);
  }
  store.commit({ contents, records });
  return {
    rows,
    stored: { trials: newTrials, verdicts: newVerdicts },
    sources: [...sources].map(([source, trials]) => ({ source, trials })),
  };
}

function makeSlot(
  line: number,
  source: string,
  variant: Variant,
  testCase: Case,
  n: number,
  evaluation: Hash,
  config: Config,
): Slot {
  const outputs = testCase.stages.map((stage) => {
    const text = importedOutputText(source);
    const record: OutputRecord = {
      v: RECORD_VERSION,
      kind: "output",
      content: hashText(text),
      parent: null,
      // Keys, not names: a case with a changed input, or a variant with changed settings, is a
      // new trial with new outputs, so it never reads verdicts imported for the old one.
      locator: `imported ${variant.key} ${testCase.key} ${n} ${evaluation} ${stage}`,
    };
    return { stage, record, text };
  });
  const trial: TrialRecord = {
    v: RECORD_VERSION,
    kind: "trial",
    ...trialExposure(config),
    variant: variant.key,
    case: testCase.key,
    n,
    attempt: 1,
    status: "complete",
    stages: outputs.map((output) => ({ name: output.stage, output: keyOf(output.record) })),
    evaluation,
    reason: null,
    source,
  };
  return { line, source, variant, case: testCase, n, trial, trialKey: keyOf(trial), outputs };
}

function parseValue(value: unknown, reason: string | null): VerdictValue | null {
  if (value === "yes" || value === "no" || value === "na") {
    return { type: value };
  }
  if (value === "unknown") {
    return { type: "unknown", reason: reason ?? "imported as unknown" };
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) {
    return { type: "score", score: value };
  }
  return null;
}

function sameVerdict(a: VerdictRecord, b: VerdictRecord): boolean {
  return JSON.stringify([a.value, a.note]) === JSON.stringify([b.value, b.note]);
}
