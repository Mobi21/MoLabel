import { type Config, PRACTICE, splitOf } from "./config.ts";
import { personItemCases } from "./gold.ts";
import { splitContext, wantedVerdicts } from "./grade.ts";
import { isJudge, judgeStatus } from "./judge.ts";
import { isPerson, itemKey } from "./person.ts";
import { type Hash, keyOf, type VerdictRecord } from "./records.ts";
import type { Store, Stored } from "./store.ts";

function currentVerdictItems(config: Config, store: Store, entries: Stored[]) {
  const cases = new Map(config.cases.map((entry) => [entry.key, entry]));
  const verdicts = new Set<Hash>();
  for (const entry of entries) {
    if (entry.record.kind !== "trial") continue;
    const testCase = cases.get(entry.record.case);
    if (testCase === undefined) continue;
    for (const check of config.checks) {
      for (const wanted of wantedVerdicts(check, { ...entry, record: entry.record }, testCase))
        verdicts.add(wanted.key);
    }
  }
  const person = new Set<Hash>();
  for (const check of config.checks.filter(isPerson)) {
    for (const item of personItemCases(config, store, check).keys()) person.add(item);
  }
  return { verdicts, person };
}

/** Reconstruct the key or keyless context of archived whole-output verdicts from the
 * stored case and trial, even when that case has disappeared from the config. */
function archivedContexts(entries: Stored[], allowed: Set<Hash>) {
  const cases = new Map(
    entries.flatMap(({ key, record }) => (record.kind === "case" ? [[key, record] as const] : [])),
  );
  const origins = new Map<Hash, Map<Hash, Set<Hash>>>();
  for (const { key, record } of entries) {
    if (record.kind !== "trial") continue;
    const testCase = cases.get(record.case);
    if (testCase === undefined) continue;
    for (const context of [null, testCase.key, key]) {
      const hash = splitContext(testCase.split, context);
      const casesByOutput = origins.get(hash) ?? new Map<Hash, Set<Hash>>();
      origins.set(hash, casesByOutput);
      const outputs = context === key ? [""] : record.stages.map((stage) => stage.output);
      for (const output of outputs) {
        const owners = casesByOutput.get(output) ?? new Set<Hash>();
        owners.add(record.case);
        casesByOutput.set(output, owners);
      }
    }
  }
  return (record: VerdictRecord): boolean | undefined => {
    const casesByOutput = record.context === null ? undefined : origins.get(record.context);
    if (!casesByOutput) return undefined;
    const outputs = record.outputs.length === 0 ? [""] : record.outputs;
    const [first = "", ...rest] = outputs;
    const owners = casesByOutput.get(first);
    let found = false;
    for (const owner of owners ?? []) {
      if (!rest.every((output) => casesByOutput.get(output)?.has(owner))) continue;
      if (!allowed.has(owner)) return false;
      found = true;
    }
    return found || undefined;
  };
}

/** Preserve the store's order and historical records, excluding other splits' evidence. */
export function exportLines(store: Store | null, config: Config): string {
  if (store === null) return "";

  const all = store.all();
  const currentById = new Map(config.allCases.map((entry) => [entry.record.id, splitOf(entry)]));
  const allowedCases = new Set(config.cases.map((entry) => entry.key));
  const foreignCases = new Set(
    config.allCases.filter((entry) => splitOf(entry) !== config.split).map((entry) => entry.key),
  );
  for (const { record, key } of all) {
    if (record.kind !== "case") continue;
    const current = currentById.get(record.id);
    const stored = record.split ?? PRACTICE;
    // A removed case keeps its recorded split. Reassignment also protects its old versions.
    if (
      stored !== config.split ||
      (current !== undefined && current !== config.split) ||
      ("heldOut" in record && record.heldOut === true)
    ) {
      foreignCases.add(key);
    } else {
      allowedCases.add(key);
    }
  }

  const hiddenTrials = new Set<Hash>();
  const hiddenOutputs = new Set<Hash>();
  const visibleOutputs = new Set<Hash>();
  const visiblePlans = new Set<Hash>();
  for (const { record, key } of all) {
    if (record.kind === "trial") {
      const hidden = !allowedCases.has(record.case);
      if (hidden) hiddenTrials.add(key);
      const outputs = hidden ? hiddenOutputs : visibleOutputs;
      for (const stage of record.stages) outputs.add(stage.output);
    } else if (
      record.kind === "plan" &&
      (record.split === config.split ||
        (record.split === undefined && (config.split === PRACTICE || record.slots.length > 0))) &&
      record.slots.every((slot) => allowedCases.has(slot.case)) &&
      record.evaluation.cases.every((caseKey) => allowedCases.has(caseKey))
    ) {
      visiblePlans.add(key);
    }
  }

  // An imported placeholder names its case in the locator. A part inherits its
  // parent's visibility even when no trial points directly to the part.
  const excludedOutputs = new Set(
    [...hiddenOutputs].filter((output) => !visibleOutputs.has(output)),
  );
  const children = new Map<Hash, Hash[]>();
  for (const { key, record } of all) {
    if (record.kind !== "output") continue;
    if (record.parent !== null) {
      const siblings = children.get(record.parent) ?? [];
      siblings.push(key);
      children.set(record.parent, siblings);
    } else if (record.locator?.startsWith("imported ")) {
      const caseKey = record.locator.split(" ")[2];
      if (caseKey === undefined || !allowedCases.has(caseKey)) excludedOutputs.add(key);
    }
  }
  // Set iteration visits newly added descendants and terminates on repeated keys.
  for (const parent of excludedOutputs) {
    for (const child of children.get(parent) ?? []) excludedOutputs.add(child);
  }

  // A verdict without a recorded source case may need its exact grading or review item
  // reconstructed if the same output bytes occur on both sides of the split.
  let legacyItems: { verdicts: Set<Hash>; person: Set<Hash> } | undefined;
  let archived: ReturnType<typeof archivedContexts> | undefined;
  const visibleVerdict = (record: VerdictRecord, key: Hash): boolean => {
    if (record.outputs.some((output) => excludedOutputs.has(output))) return false;
    if (record.case !== undefined) return allowedCases.has(record.case);
    if (
      foreignCases.size === 0 ||
      (record.outputs.length > 0 && record.outputs.every((output) => !hiddenOutputs.has(output)))
    )
      return true;
    archived ??= archivedContexts(all, allowedCases);
    const owner = archived(record);
    if (owner !== undefined) return owner;
    legacyItems ??= currentVerdictItems(config, store, all);
    return legacyItems.verdicts.has(key) || legacyItems.person.has(itemKey(record));
  };

  const verdicts = new Set<Hash>();
  const hiddenGraders = new Set<Hash>();
  const visibleGraders = new Set(config.checks.map((check) => check.graderKey));
  for (const { key, record } of all) {
    if (record.kind !== "verdict") continue;
    if (visibleVerdict(record, key)) {
      verdicts.add(key);
      visibleGraders.add(record.grader);
    } else {
      hiddenGraders.add(record.grader);
    }
  }
  const practiceOnly =
    config.split === PRACTICE &&
    foreignCases.size === 0 &&
    !all.some(
      ({ record }) =>
        record.kind === "unseal" || (record.kind === "plan" && record.split !== undefined),
    );
  const knownCalibrations = new Set<Hash>();
  for (const check of config.checks.filter(isJudge)) {
    const status = judgeStatus(check, store, config.split);
    if (status.state !== "not checked") knownCalibrations.add(keyOf(status.record));
  }
  return all
    .filter(({ record, key }) => {
      switch (record.kind) {
        case "case":
          return allowedCases.has(key);
        case "trial":
          return !hiddenTrials.has(key);
        case "output":
          return !excludedOutputs.has(key);
        case "verdict":
          return verdicts.has(key);
        case "grader":
          return !hiddenGraders.has(key) || visibleGraders.has(key);
        case "plan":
          return visiblePlans.has(key);
        case "run":
        case "decision":
          return visiblePlans.has(record.plan);
        case "measurement":
        case "discard":
          return !hiddenTrials.has(record.trial);
        case "calibration":
          return (
            record.split === config.split ||
            knownCalibrations.has(key) ||
            (record.split === undefined && practiceOnly)
          );
        case "review":
        case "usage":
          return (
            (record.split === config.split || (record.split === undefined && practiceOnly)) &&
            (record.cases ?? []).every((id) => allowedCases.has(id))
          );
        case "unseal":
          return record.split === config.split;
        case "check":
        case "claim":
        case "variant":
          return true;
        default:
          return false;
      }
    })
    .map(({ key, record }) => `${JSON.stringify({ kind: record.kind, key, record })}\n`)
    .join("");
}
