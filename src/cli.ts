import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { LockedError, takeRunLock } from "./lock.ts";
import { makePlan, type Plan } from "./plan.ts";
import type { TrialRecord } from "./records.ts";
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
}

const USAGE = `Usage: molabel [--version] [--help]
       molabel run [--go] [--held-out] [--json]

  run             print the plan: what is stored and what is left to run
  run --go        run what is left and store each trial; the same command resumes
  --held-out      include held-out cases
  --json          print the same facts as JSON
`;

const RUN_FLAGS = new Set(["--go", "--held-out", "--json"]);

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

function storedTrials(project: string): TrialRecord[] {
  if (!existsSync(join(project, STORE_DIR, "store.db"))) {
    return [];
  }
  const store = new Store(join(project, STORE_DIR));
  try {
    return store.list("trial").map((entry) => entry.record);
  } finally {
    store.close();
  }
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
    `Expected slots: ${plan.record.slots.length} (family, case, trial, stage)`,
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
    if (flags.has("--go") && plan.tasks.length === 0) {
      ran = { ran: 0, complete: 0, partial: 0, failed: 0 };
    } else if (flags.has("--go")) {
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

export async function runCli(argv: readonly string[], options: CliOptions): Promise<CliResult> {
  const [first, ...rest] = argv;
  if (first === "--version" || first === "-V") {
    return { exitCode: EXIT_OK, stdout: `${packageVersion()}\n`, stderr: "" };
  }
  if (first === undefined || first === "--help" || first === "-h") {
    return { exitCode: EXIT_OK, stdout: USAGE, stderr: "" };
  }
  if (first !== "run") {
    return usageError(`unknown argument ${first}`);
  }
  const unknown = rest.find((flag) => !RUN_FLAGS.has(flag));
  if (unknown !== undefined) {
    return usageError(`unknown argument ${unknown}`);
  }
  try {
    return await run(new Set(rest), options);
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
