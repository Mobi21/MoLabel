import type { Config } from "./config.ts";
import { personItemCases } from "./gold.ts";
import { wantedVerdicts } from "./grade.ts";
import { isJudge, judgeStatus } from "./judge.ts";
import { isPerson, itemKey } from "./person.ts";
import { splitPlans } from "./plan.ts";
import { type Hash, keyOf } from "./records.ts";
import type { Store } from "./store.ts";

/** Preserve store order, following references from cases that belong to this split today. */
export function exportLines(store: Store | null, config: Config): string {
  if (store === null) return "";
  const cases = new Map(config.cases.map((c) => [c.key, c]));
  const trials = new Set<Hash>();
  const outputs = new Set<Hash>();
  const verdicts = new Set<Hash>();
  const variants = new Set(config.variants.map((v) => v.key));
  const graders = new Set(config.checks.map((check) => check.graderKey));
  const claims = new Set(config.claims.map((claim) => keyOf(claim.record)));
  const checks = new Set(config.checks.map((check) => check.key));
  const calibrations = new Set<Hash>();
  const personItems = new Set<Hash>();
  for (const check of config.checks) {
    if (isPerson(check)) {
      for (const item of personItemCases(config, store, check).keys()) personItems.add(item);
    } else if (isJudge(check)) {
      const status = judgeStatus(check, store, config.split);
      if (status.state !== "not checked") calibrations.add(keyOf(status.record));
    }
  }
  for (const trial of store.list("trial")) {
    const testCase = cases.get(trial.record.case);
    if (testCase === undefined) continue;
    trials.add(trial.key);
    variants.add(trial.record.variant);
    for (const stage of trial.record.stages) outputs.add(stage.output);
    for (const check of config.checks) {
      for (const wanted of wantedVerdicts(check, trial, testCase)) verdicts.add(wanted.key);
    }
  }
  const plans = new Set(splitPlans(config, store).map((entry) => entry.key));
  for (const { key, record } of store.list("verdict")) {
    if (personItems.has(itemKey(record))) verdicts.add(key);
    if (verdicts.has(key)) graders.add(record.grader);
  }
  return store
    .all()
    .filter(({ key, record }) => {
      switch (record.kind) {
        case "case":
          return cases.has(key);
        case "trial":
          return trials.has(key);
        case "output":
          return outputs.has(key);
        case "verdict":
          return verdicts.has(key);
        case "grader":
          return graders.has(key);
        case "variant":
          return variants.has(key);
        case "check":
          return checks.has(key);
        case "claim":
          return claims.has(key);
        case "plan":
          return plans.has(key);
        case "run":
        case "decision":
          return plans.has(record.plan);
        case "measurement":
        case "discard":
          return trials.has(record.trial);
        case "calibration":
          return calibrations.has(key);
        case "review":
        case "usage":
          return record.split === config.split && (record.cases ?? []).every((c) => cases.has(c));
        case "unseal":
          return record.split === config.split;
        default:
          return false;
      }
    })
    .map(({ key, record }) => `${JSON.stringify({ kind: record.kind, key, record })}\n`)
    .join("");
}
