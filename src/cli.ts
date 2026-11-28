import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, loadConfig } from "./config.ts";
import { type GradeSummary, grade } from "./grade.ts";
import { LockedError, type RunLock, takeRunLock } from "./lock.ts";
import { makePlan, type Plan } from "./plan.ts";
import type { TrialRecord } from "./records.ts";
import { makeReport, reportText } from "./report.ts";
import { type RunSummary, runPlan } from "./runner.ts";
import { Store } from "./store.ts";
import { LineError } from "./toml.ts";

export const EXIT_OK = 0;
/** Some trials failed. Running the same command again retries them. */
export const EXIT_TRIALS_FAILED = 1;
export const EXIT_USAGE = 64;
export const EXIT_CONFIG = 78;
/** Another run --go holds the project. */
export const EXIT_LOCKED = 75;
/** Stopped by Ctrl+C. Running the same command again resumes. */
export const EXIT_STOPPED = 130;
/**
 * `report` found a claim whose final result is "worse", not weak. Interim, weak and "cannot
 * tell" results never give it.
 */
export const EXIT_REGRESSION = 3;

/** The store's folder inside the project. */
export const STORE_DIR = ".molabel";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliOptions {
  /** The project folder, which holds molabel.toml. */
  readonly cwd: string;
  /** Called with one line each time a trial is stored. */
  readonly progress?: (line: string) => void;
  /** Aborted to stop a run: the running commands are ended and their trials not stored. */
  readonly stop?: AbortSignal;
  /**
   * Takes the run lock for `report`, `takeRunLock` by default. A test passes its own to act
   * between the report's first read and its lock, as another process could.
   */
  readonly reportLock?: (directory: string) => RunLock;
}

const USAGE = `Usage: molabel [--version] [--help]
       molabel run [--go] [--held-out] [--json]
       molabel grade [--json]
       molabel report [--held-out] [--json]

  run             print the plan: what is stored and what is left to run
  run --go        run what is left and store each trial; the same command resumes
  grade           answer the checks that stored trials are missing; runs no trial
  report          each claim's decision, pass rates per variant and check, and
                  measurement means; exits 3 when a claim's final result is worse
  --held-out      include held-out cases
  --json          print the same facts as JSON
`;

const FLAGS: Record<string, ReadonlySet<string>> = {
  run: new Set(["--go", "--held-out", "--json"]),
  grade: new Set(["--json"]),
  report: new Set(["--held-out", "--json"]),
};

function packageVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return manifest.version;
}

function usageError(message: string): CliResult {
  return { exitCode: EXIT_USAGE, stdout: "", stderr: `molabel: ${message}\n${USAGE}` };
}

/** Opens the project's store for reading, or gives null when there is none yet. */
function withStoredRecords<T>(project: string, use: (store: Store | null) => T): T {
  if (!existsSync(join(project, STORE_DIR, "store.db"))) {
    return use(null);
  }
  const store = new Store(join(project, STORE_DIR));
  try {
    return use(store);
  } finally {
    store.close();
  }
}

function storedTrials(project: string): TrialRecord[] {
  return withStoredRecords(
    project,
    (store) => store?.list("trial").map((entry) => entry.record) ?? [],
  );
}

function planFacts(plan: Plan, ran: RunSummary | null) {
  return {
    plan: plan.key,
    evaluation: plan.evaluation,
    variants: plan.variants.map((variant) => ({ name: variant.name, key: variant.key })),
    cases: { included: plan.cases.length, heldOutLeftOut: plan.heldOutLeftOut },
    slots: plan.record.slots.length,
    trials: plan.trials,
    ran,
  };
}

function planText(plan: Plan, ran: RunSummary | null): string {
  const { trials } = plan;
  const names = plan.variants.map((variant) => variant.name).join(", ");
  const heldOut = plan.heldOutLeftOut > 0 ? ` (${plan.heldOutLeftOut} held out, left out)` : "";
  const lines = [
    `Plan ${plan.key.slice(0, 12)}: ${plan.variants.length} variants (${names}), ${plan.cases.length} cases${heldOut}`,
    `Evaluation settings ${plan.evaluation.slice(0, 12)}`,
    `Expected slots: ${plan.record.slots.length} (family, case, trial, stage${plan.record.slots[0]?.check ? ", check" : ""})`,
    `Trials: ${trials.total} in all, ${trials.done} done, ${trials.toRun} to run, ${trials.toRetry} to retry, ${trials.exhausted} out of attempts`,
  ];
  const left = trials.toRun + trials.toRetry;
  if (ran !== null && ran.ran > 0) {
    lines.push(
      `Ran ${ran.ran} trials: ${ran.complete} complete, ${ran.partial} partial, ${ran.failed} failed`,
    );
    if (ran.failed > 0) {
      lines.push("Run the same command again to retry the failed trials.");
    }
  } else if (left === 0) {
    lines.push("Nothing to run.");
  } else {
    lines.push(`Nothing was run. Add --go to run ${left} trials.`);
  }
  return `${lines.join("\n")}\n`;
}

async function run(flags: ReadonlySet<string>, options: CliOptions): Promise<CliResult> {
  const project = options.cwd;
  const config = loadConfig(project);
  // Held from before the stored trials are read until the last trial is committed, so two
  // runs never plan and run the same trial.
  const lock = flags.has("--go") ? takeRunLock(join(project, STORE_DIR)) : null;
  try {
    const plan = makePlan(config, storedTrials(project), { heldOut: flags.has("--held-out") });
    let ran: RunSummary | null = null;
    // Even with nothing to run, the plan and the run record are saved: a config with a new
    // check makes a new plan whose trials are all stored already.
    if (flags.has("--go")) {
      const store = new Store(join(project, STORE_DIR));
      try {
        let stored = 0;
        ran = await runPlan(
          plan,
          config,
          project,
          store,
          (trial, task) => {
            stored += 1;
            options.progress?.(
              `[${stored}/${plan.tasks.length}] ${task.variant.name} ${task.case.record.id} trial ${task.n} attempt ${task.attempt}: ${trial.status}${trial.reason === null ? "" : ` (${trial.reason})`}`,
            );
          },
          options.stop,
        );
      } finally {
        store.close();
      }
    }
    const stdout = flags.has("--json")
      ? `${JSON.stringify(planFacts(plan, ran), null, 2)}\n`
      : planText(plan, ran);
    if (options.stop?.aborted && ran !== null) {
      return {
        exitCode: EXIT_STOPPED,
        stdout,
        stderr: `molabel: stopped after storing ${ran.ran} trials. Run the same command to resume.\n`,
      };
    }
    const exitCode = ran !== null && ran.failed > 0 ? EXIT_TRIALS_FAILED : EXIT_OK;
    return { exitCode, stdout, stderr: "" };
  } finally {
    lock?.release();
  }
}

function gradeText(summary: GradeSummary, config: Config): string {
  const lines = [
    `Checks: ${config.checks.length === 0 ? "none configured" : config.checks.map((check) => check.name).join(", ")}`,
    `Graded ${summary.graded} checks on trials: ${summary.yes} yes, ${summary.no} no, ${summary.unknown} unknown, in ${summary.verdicts} new verdicts. ${summary.alreadyStored} were graded already.`,
  ];
  if (config.measurements !== null) {
    lines.push(
      `Stored ${summary.measurements} measurements from the ${config.measurements} stage.`,
    );
  }
  for (const problem of summary.problems) {
    lines.push(`Not measured: ${problem}`);
  }
  return `${lines.join("\n")}\n`;
}

async function gradeCommand(flags: ReadonlySet<string>, options: CliOptions): Promise<CliResult> {
  const project = options.cwd;
  const config = loadConfig(project);
  // The same lock as run --go, so grading never reads a trial that is half written by a run
  // and two grades never answer the same check twice.
  const lock = takeRunLock(join(project, STORE_DIR));
  try {
    const store = new Store(join(project, STORE_DIR));
    let summary: GradeSummary;
    try {
      summary = await grade(config, project, store, options.stop);
    } finally {
      store.close();
    }
    const stdout = flags.has("--json")
      ? `${JSON.stringify(summary, null, 2)}\n`
      : gradeText(summary, config);
    if (options.stop?.aborted) {
      return {
        exitCode: EXIT_STOPPED,
        stdout,
        stderr: "molabel: stopped. Run the same command to grade the rest.\n",
      };
    }
    return { exitCode: EXIT_OK, stdout, stderr: "" };
  } finally {
    lock.release();
  }
}

/**
 * Prints the report. A look reached for the first time is stored, so later reports can count
 * the final results of each comparison. A report with nothing new to store only reads and
 * takes no lock. Otherwise it takes the run lock, stores the new looks, a look another report
 * stored first being skipped by its key, and makes the report again under the lock, so the
 * counts it prints are the stored ones. If another molabel holds the lock, the report is
 * printed from what it read and says its final results are not recorded yet.
 */
function reportCommand(flags: ReadonlySet<string>, options: CliOptions): CliResult {
  const config = loadConfig(options.cwd);
  const heldOut = { heldOut: flags.has("--held-out") };
  let unrecorded: string | undefined;
  const report = withStoredRecords(options.cwd, (store) => {
    const first = makeReport(config, store, heldOut);
    if (store === null || first.toRecord.length === 0) {
      return first;
    }
    let lock: RunLock;
    try {
      lock = (options.reportLock ?? takeRunLock)(join(options.cwd, STORE_DIR));
    } catch (error) {
      if (!(error instanceof LockedError)) {
        throw error;
      }
      unrecorded = `${first.toRecord.length} final results are not recorded yet, because another molabel holds the project, so the final-result counts shown are of recorded results only. The next report records them.`;
      return first;
    }
    try {
      store.commit({ records: first.toRecord });
      return makeReport(config, store, heldOut);
    } finally {
      lock.release();
    }
  });
  const { toRecord, ...shown } = report;
  const stdout = flags.has("--json")
    ? `${JSON.stringify({ ...shown, unrecorded: toRecord.length }, null, 2)}\n`
    : reportText(report, config, { unrecorded });
  const regression = report.claims.list.some(
    (claim) =>
      claim.decision.state === "decided" &&
      claim.decision.result === "worse" &&
      !claim.decision.weak,
  );
  return { exitCode: regression ? EXIT_REGRESSION : EXIT_OK, stdout, stderr: "" };
}

export async function runCli(argv: readonly string[], options: CliOptions): Promise<CliResult> {
  const [first, ...rest] = argv;
  if (first === "--version" || first === "-V") {
    return { exitCode: EXIT_OK, stdout: `${packageVersion()}\n`, stderr: "" };
  }
  if (first === undefined || first === "--help" || first === "-h") {
    return { exitCode: EXIT_OK, stdout: USAGE, stderr: "" };
  }
  const allowed = Object.hasOwn(FLAGS, first) ? FLAGS[first] : undefined;
  if (allowed === undefined) {
    return usageError(`unknown argument ${first}`);
  }
  const unknown = rest.find((flag) => !allowed.has(flag));
  if (unknown !== undefined) {
    return usageError(`unknown argument ${unknown}`);
  }
  const flags = new Set(rest);
  try {
    if (first === "grade") {
      return await gradeCommand(flags, options);
    }
    if (first === "report") {
      return reportCommand(flags, options);
    }
    return await run(flags, options);
  } catch (error) {
    if (error instanceof LineError) {
      return { exitCode: EXIT_CONFIG, stdout: "", stderr: `molabel: ${error.message}\n` };
    }
    if (error instanceof LockedError) {
      return { exitCode: EXIT_LOCKED, stdout: "", stderr: `molabel: ${error.message}\n` };
    }
    throw error;
  }
}
