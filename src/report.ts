import { type Config, OWN_MEASUREMENT } from "./config.ts";
import { wantedVerdict } from "./grade.ts";
import { finishedTrials, makePlan, trialSlot } from "./plan.ts";
import type { Hash, VerdictValue } from "./records.ts";
import type { Store } from "./store.ts";

export interface Rates {
  /** Expected slots for this variant and check. */
  readonly slots: number;
  /** Slots with a stored verdict. The rest have no finished trial or are not graded yet. */
  readonly graded: number;
  readonly yes: number;
  readonly no: number;
  readonly unknown: number;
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
export function rates(values: readonly VerdictValue[], slots: number): Rates {
  let yes = 0;
  let no = 0;
  let unknown = 0;
  for (const value of values) {
    if (value.type === "yes") {
      yes += 1;
    } else if (value.type === "no") {
      no += 1;
    } else if (value.type === "unknown") {
      unknown += 1;
    }
  }
  const all = yes + no + unknown;
  const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);
  return {
    slots,
    graded: all,
    yes,
    no,
    unknown,
    passRate: share(yes, yes + no),
    unknownShare: share(unknown, all),
    ifUnknownFail: share(yes, all),
    ifUnknownPass: share(yes + unknown, all),
  };
}

export interface Report {
  readonly plan: Hash;
  /** Whether a `run --go` saved this plan. */
  readonly planSaved: boolean;
  readonly cases: { readonly included: number; readonly heldOutLeftOut: number };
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
    }[];
  };
  readonly checks: readonly {
    readonly name: string;
    readonly stage: string;
    readonly variants: readonly ({ readonly variant: string } & Rates)[];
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
 * Pass rates per variant and check, over the slots of the plan the config gives, and the
 * mean of each measurement per variant. It only reads. Held-out cases are left out unless
 * `heldOut` is set. It makes no decision.
 */
export function makeReport(
  config: Config,
  store: Store | null,
  options: { readonly heldOut: boolean },
): Report {
  const trials = store?.list("trial") ?? [];
  const plan = makePlan(
    config,
    trials.map((entry) => entry.record),
    options,
  );
  const finished = finishedTrials(trials, plan.evaluation);
  const verdicts = new Map((store?.list("verdict") ?? []).map((entry) => [entry.key, entry]));
  const cases = new Map(plan.cases.map((entry) => [entry.key, entry]));

  const checks = config.checks.map((check) => ({
    name: check.name,
    stage: check.stage,
    variants: config.variants.map((variant) => {
      const values: VerdictValue[] = [];
      let slots = 0;
      for (const slot of plan.record.slots) {
        const testCase = cases.get(slot.case);
        if (slot.check !== check.key || testCase === undefined) {
          continue;
        }
        slots += 1;
        const trial = finished.get(trialSlot(variant.key, slot.case, slot.n));
        if (trial === undefined) {
          continue;
        }
        const verdict = verdicts.get(wantedVerdict(check, trial, testCase).key);
        if (verdict !== undefined) {
          values.push(verdict.record.value);
        }
      }
      return { variant: variant.name, ...rates(values, slots) };
    }),
  }));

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
    (entry) => entry.record.evaluation === plan.evaluation,
  );
  const atRunStart = firstRun?.record.claimsFile ?? null;
  return {
    plan: plan.key,
    planSaved: store?.has("plan", plan.key) ?? false,
    cases: { included: plan.cases.length, heldOutLeftOut: plan.heldOutLeftOut },
    claims: {
      current: config.claimsFile,
      atRunStart,
      changed: atRunStart !== null && atRunStart !== config.claimsFile,
      list: config.claims.map(({ name, record }) => ({
        name,
        text: record.text,
        measure: record.measure,
        left: record.left,
        right: record.right,
        improveBy: record.improveBy,
        regressBy: record.regressBy,
      })),
    },
    checks,
    measurements,
  };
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

export function reportText(report: Report, config: Config): string {
  const lines: string[] = [];
  const short = (hash: Hash | null): string => (hash === null ? "none" : hash.slice(0, 12));
  if (report.claims.changed) {
    lines.push(
      `Claims changed since the run started: it started under claims ${short(report.claims.atRunStart)}, and this report reads claims ${short(report.claims.current)}.`,
    );
  }
  const names = config.variants.map((variant) => variant.name).join(", ");
  const heldOut =
    report.cases.heldOutLeftOut > 0 ? ` (${report.cases.heldOutLeftOut} held out, left out)` : "";
  lines.push(
    `Plan ${short(report.plan)}: ${config.variants.length} variants (${names}), ${report.cases.included} cases${heldOut}`,
  );
  if (report.claims.atRunStart === null) {
    lines.push("No run has started under these evaluation settings. Run molabel run --go.");
  } else if (!report.planSaved) {
    lines.push("This plan is not saved yet. molabel run --go saves it.");
  }
  if (config.checks.length === 0) {
    lines.push("No checks are configured. Add a [checks.<name>] table to molabel.toml.");
  }
  let ungraded = 0;
  for (const check of report.checks) {
    lines.push("", `Check ${check.name}, on stage ${check.stage}`);
    lines.push(
      ...table([
        ["variant", "pass", "", "unknown", "if unknown fail", "if unknown pass", "graded"],
        ...check.variants.map((row) => [
          row.variant,
          `${row.yes}/${row.yes + row.no}`,
          percent(row.passRate),
          `${row.unknown}/${row.graded} ${percent(row.unknownShare)}`,
          percent(row.ifUnknownFail),
          percent(row.ifUnknownPass),
          `${row.graded}/${row.slots}`,
        ]),
      ]),
    );
    ungraded += check.variants.reduce((sum, row) => sum + row.slots - row.graded, 0);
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
  if (ungraded > 0) {
    lines.push(
      "",
      `${ungraded} slots have no verdict. molabel run --go runs missing trials, and molabel grade grades them.`,
    );
  }
  return `${lines.join("\n")}\n`;
}
