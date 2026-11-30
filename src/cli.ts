import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  type Claim,
  CONFIG_FILE,
  type Config,
  gradingFiles,
  loadConfig,
  onTree,
  PRACTICE,
  STORE_FOLDER,
  type Variant,
} from "./config.ts";
import { cachedDoctor, doctor, doctorText, routesToCheck } from "./doctor.ts";
import { goldLines, goldText } from "./gold.ts";
import { type GradeSummary, grade, usageTotals } from "./grade.ts";
import { type ImportSummary, importVerdicts } from "./import.ts";
import { InitRefused, init, initText } from "./init.ts";
import {
  type CalibrateResult,
  calibrate,
  defaultRouteMaker,
  isJudge,
  judgeNeeded,
  judgeStatus,
  type RouteMaker,
  statusText,
} from "./judge.ts";
import { LockedError, type RunLock, StoreFolderError, takeRunLock } from "./lock.ts";
import { isPerson } from "./person.ts";
import { discardedTrials, makePlan, type Plan } from "./plan.ts";
import {
  type DiscardRecord,
  type Hash,
  hashJson,
  type Json,
  keyOf,
  RECORD_VERSION,
  type TrialRecord,
  type VariantRecord,
} from "./records.ts";
import { claimHeadline, makeReport, type Report, reportText } from "./report.ts";
import { type ReviewSession, startReview } from "./review/server.ts";
import { DEFAULT_ROUTES, projectRoutes } from "./routes/index.ts";
import { type RunSummary, runPlan } from "./runner.ts";
import {
  statusText as blockersText,
  configStatus,
  gate,
  type LimitMark,
  projectStatus,
  type Status,
} from "./status.ts";
import { Store } from "./store.ts";
import { LineError, parseToml } from "./toml.ts";
import {
  commitTreeHash,
  findRepo,
  GitError,
  type Repo,
  resolveRef,
  SubmoduleError,
  workingTreeHash,
} from "./variants.ts";
import {
  prepareWorktree,
  removeWorktrees,
  SetupError,
  type Worktree,
  WorktreeError,
  worktreesHome,
} from "./worktrees.ts";

export const EXIT_OK = 0;
/**
 * Some trials failed, or were discarded because the working tree changed while they ran, or
 * a worktree could not be set up. Running the same command again runs them.
 */
export const EXIT_TRIALS_FAILED = 1;
export const EXIT_USAGE = 64;
export const EXIT_CONFIG = 78;
/** Another run --go holds the project. */
export const EXIT_LOCKED = 75;
/** Stopped by Ctrl+C. Running the same command again resumes. */
export const EXIT_STOPPED = 130;
/**
 * `report` found a claim whose final result is "worse", not weak, or `compare` found the
 * working tree worse on a check. Interim, weak and "cannot tell" results never give it.
 */
export const EXIT_REGRESSION = 3;
/**
 * A judge's route reported a usage limit, so grading stopped. What was graded is stored, and
 * the same command resumes once the limit resets.
 */
export const EXIT_LIMITED = 4;
/** `status` found something that blocks a final decision. */
export const EXIT_BLOCKED = 5;
/** `gate --strict` found a claim whose evaluation did not complete. */
export const EXIT_GATE_INCOMPLETE = 6;

/** Flags that take a value, by command. */
export const VALUE_FLAGS: Record<string, readonly string[]> = {
  run: ["--split"],
  grade: ["--split"],
  import: ["--split"],
  report: ["--split"],
  compare: ["--variant", "--split"],
  calibrate: ["--split"],
  status: ["--split"],
  gate: ["--split"],
  export: ["--out", "--split"],
  review: ["--reviewer", "--seed", "--limit", "--split"],
  gold: ["--check", "--out", "--split"],
};

/** Where `grade` notes the usage limit it stopped at, until a grade ends without one. */
const LIMIT_FILE = "grade-limit.json";

/** The store's folder inside the project. */
export const STORE_DIR = STORE_FOLDER;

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
  /** The environment doctor reads PATH and key variables from, process.env by default. */
  readonly env?: NodeJS.ProcessEnv;
  /** Called with the review session once its page is served, so a test can drive it. */
  readonly onReview?: (session: ReviewSession) => void;
  /** Makes the routes judges ask through. A test passes its own to see each prompt. */
  readonly routes?: RouteMaker;
  /** The split the command works on, from `--split`; practice when not given. */
  readonly split?: string;
}

const USAGE = `Usage: molabel [--version] [--help]
       molabel run [--go] [--split <name>] [--json]
       molabel grade [--split <name>] [--json]
       molabel import <file> [--split <name>] [--json]
       molabel report [--split <name>] [--json]
       molabel compare <ref> [--variant <name>] [--split <name>] [--json]
       molabel clean
       molabel doctor [--fresh] [--json]
       molabel calibrate [--split <name>] [--json]
       molabel init [--json]
       molabel review [--split <name>] [--reviewer <name>] [--seed <n>] [--limit <n>] [--open]
       molabel gold [--split <name>] [--check <name>] [--out <file>]
       molabel status [--split <name>] [--json]
       molabel gate [--split <name>] [--strict] [--json]
       molabel export [--split <name>] [--markdown] [--out <file>]

  run             print the plan: what is stored and what is left to run
  run --go        run what is left and store each trial; the same command resumes
  grade           answer the checks that stored trials are missing; runs no trial
  import <file>   store verdicts graded elsewhere, from JSON Lines rows; refuses the
                  whole file at the first bad row, and stores nothing twice
  report          each claim's decision, pass rates per variant and check, and
                  measurement means; exits 3 when a claim's final result is worse
  compare <ref>   run the cases on the working tree and on a git ref, grade both, and
                  decide each check; exits 3 when the working tree is worse
  --variant       run both sides of compare with that variant's settings
  clean           remove the git worktrees compare made for this project
  init            write a starter molabel.toml from what this folder holds, and a cases
                  file if none is found; never overwrites; asks nothing
  review          serve a local page where a person answers the person checks, from the
                  keyboard; prints its address; --open also opens it in a browser
  gold            write the settled answers of each person check to gold/<check>.jsonl,
                  for git; a pass or fail gold file can be a judge's known items
  status          what blocks a final decision, each with the command to run next;
                  exits 5 while something blocks
  gate            exit 3 when a claim's final result is worse; --strict also exits 6
                  when a claim's evaluation did not complete
  export          the store as JSON Lines, or with --markdown the report for a pull
                  request; to stdout or to the file --out names
  calibrate       run each judge on its known-answer items; a judge's verdicts count
                  only once it has passed; exits 1 when one fails, 4 at a usage limit
  doctor          find the model routes on this machine, ask each a test question,
                  and suggest a judge and a fallback; cached until --fresh
  --split         work on that split's cases, practice by default; a sealed split also
                  needs --unseal, and every opening is recorded
  --json          print the same facts as JSON
`;

/** Each command and the flags it takes. The docs test checks README and the skill against it. */
export const FLAGS: Record<string, ReadonlySet<string>> = {
  run: new Set(["--go", "--unseal", "--json"]),
  grade: new Set(["--unseal", "--json"]),
  import: new Set(["--unseal", "--json"]),
  report: new Set(["--unseal", "--json"]),
  compare: new Set(["--unseal", "--json"]),
  clean: new Set(),
  doctor: new Set(["--fresh", "--json"]),
  calibrate: new Set(["--unseal", "--json"]),
  init: new Set(["--json"]),
  status: new Set(["--unseal", "--json"]),
  gate: new Set(["--unseal", "--strict", "--json"]),
  export: new Set(["--unseal", "--markdown"]),
  review: new Set(["--unseal", "--open"]),
  gold: new Set(["--unseal"]),
};

/** The commands that work on one split, and so take `--split <name>` and `--unseal`. */
const SPLIT_COMMANDS = new Set([
  "run",
  "grade",
  "import",
  "report",
  "compare",
  "calibrate",
  "status",
  "gate",
  "export",
  "review",
  "gold",
]);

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

function storedTrials(project: string): { trials: TrialRecord[]; discarded: Set<Hash> } {
  return withStoredRecords(project, (store) => ({
    trials: store?.list("trial").map((entry) => entry.record) ?? [],
    discarded: discardedTrials(store),
  }));
}

/**
 * The config, its git checkout, and the working tree's hash. The hash is null outside git and
 * in a repository with initialized submodules, and `untracked` then says why.
 */
interface Project {
  readonly config: Config;
  readonly repo: Repo | null;
  readonly tree: Hash | null;
  readonly untracked: string | null;
}

/**
 * Reads the config and places its variants on the working tree's hash, so the trials stored
 * before an edit to the project's files stop counting.
 */
function loadProject(project: string, split?: string): Project {
  const config = loadConfig(project, split);
  if (config.variants.length === 0) {
    throw new LineError(
      CONFIG_FILE,
      null,
      "no [variants.<name>] table. Declare one, or compare against a git ref with molabel compare <ref>",
    );
  }
  const repo = findRepo(project);
  if (repo === null) {
    const untracked =
      "Not in a git repository, so edits to the project's files do not make stored trials stale.";
    return { config: onTree(config, null), repo, tree: null, untracked };
  }
  try {
    const tree = workingTreeHash(project, repo, config.inputs, gradingFiles(config));
    return { config: onTree(config, tree), repo, tree, untracked: null };
  } catch (error) {
    if (!(error instanceof SubmoduleError)) {
      throw error;
    }
    const untracked = `This repository has initialized submodules (${error.paths.join(", ")}), and molabel cannot see edits inside a submodule yet, so it does not hash the tree: edits to the project's files do not make stored trials stale.`;
    return { config: onTree(config, null), repo, tree: null, untracked };
  }
}

/**
 * Hashes the working tree again after its trials ran. When it differs from `before`, each
 * trial in `trials` is set aside with a discard record, since some may have run on the old
 * files and some on the new, and the line that says so is returned. The discards stay
 * stored whatever tree a later run finds, so a tree changed and changed back reruns them.
 */
function discardIfChanged(
  store: Store,
  project: string,
  repo: Repo,
  config: Pick<Config, "inputs" | "casesPath" | "keysPath" | "allCases" | "checks">,
  before: Hash,
  trials: readonly TrialRecord[],
): string | null {
  const after = workingTreeHash(project, repo, config.inputs, gradingFiles(config));
  if (after === before) {
    return null;
  }
  const trees = `tree ${before.slice(0, 12)} before, ${after.slice(0, 12)} after`;
  store.commit({
    records: trials.map(
      (trial): DiscardRecord => ({
        v: RECORD_VERSION,
        kind: "discard",
        trial: keyOf(trial),
        reason: `the working tree changed while it ran: ${trees}`,
      }),
    ),
  });
  return `The working tree changed while its trials ran (${trees}), so the ${trials.length} trials it stored in this run are discarded and will run again. Run the same command once the files stop changing.`;
}

function progressLine(
  stored: number,
  plan: Plan,
  trial: TrialRecord,
  variant: string,
  caseId: string,
): string {
  return `[${stored}/${plan.tasks.length}] ${variant} ${caseId} trial ${trial.n} attempt ${trial.attempt}: ${trial.status}${trial.reason === null ? "" : ` (${trial.reason})`}`;
}

function planFacts(plan: Plan, ran: RunSummary | null) {
  return {
    plan: plan.key,
    evaluation: plan.evaluation,
    variants: plan.variants.map((variant) => ({ name: variant.name, key: variant.key })),
    cases: { included: plan.cases.length },
    slots: plan.record.slots.length,
    trials: plan.trials,
    ran,
  };
}

function trialCountsText(plan: Plan): string {
  const { trials } = plan;
  return `Trials: ${trials.total} in all, ${trials.done} done, ${trials.toRun} to run, ${trials.toRetry} to retry, ${trials.exhausted} out of attempts`;
}

function planText(plan: Plan, ran: RunSummary | null): string {
  const { trials } = plan;
  const names = plan.variants.map((variant) => variant.name).join(", ");
  const split = plan.cases[0]?.record.split;
  const lines = [
    `Plan ${plan.key.slice(0, 12)}: ${plan.variants.length} variants (${names}), ${plan.cases.length} cases${split === undefined ? "" : ` of split ${split}`}`,
    `Evaluation settings ${plan.evaluation.slice(0, 12)}`,
    `Expected slots: ${plan.record.slots.length} (family, case, trial, stage${plan.record.slots[0]?.check ? ", check" : ""})`,
    trialCountsText(plan),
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
  // Hashed before the lock is taken: any change after this hash, before or during the
  // trials, is caught by the hash after them.
  const { config, repo, tree, untracked } = loadProject(project, options.split);
  // Held from before the stored trials are read until the last trial is committed, so two
  // runs never plan and run the same trial.
  const lock = flags.has("--go") ? takeRunLock(join(project, STORE_DIR)) : null;
  try {
    const stored = storedTrials(project);
    const plan = makePlan(config, stored.trials, { discarded: stored.discarded });
    let ran: RunSummary | null = null;
    let changed: string | null = null;
    // Even with nothing to run, the plan and the run record are saved: a config with a new
    // check makes a new plan whose trials are all stored already.
    if (flags.has("--go")) {
      const store = new Store(join(project, STORE_DIR));
      try {
        const trials: TrialRecord[] = [];
        ran = await runPlan(
          plan,
          config,
          () => ({ project, failureNote: null }),
          store,
          (trial, task) => {
            trials.push(trial);
            options.progress?.(
              progressLine(trials.length, plan, trial, task.variant.name, task.case.record.id),
            );
          },
          options.stop,
        );
        if (repo !== null && tree !== null && trials.length > 0) {
          changed = discardIfChanged(store, project, repo, config, tree, trials);
        }
      } finally {
        store.close();
      }
    }
    const stdout = flags.has("--json")
      ? `${JSON.stringify({ ...planFacts(plan, ran), tree, discarded: changed !== null }, null, 2)}\n`
      : `${planText(plan, ran)}${untracked === null ? "" : `${untracked}\n`}${changed === null ? "" : `${changed}\n`}`;
    if (options.stop?.aborted && ran !== null) {
      return {
        exitCode: EXIT_STOPPED,
        stdout,
        stderr: `molabel: stopped after storing ${ran.ran} trials. Run the same command to resume.\n`,
      };
    }
    if (changed !== null) {
      return { exitCode: EXIT_TRIALS_FAILED, stdout, stderr: `molabel: ${changed}\n` };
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
    `Graded ${summary.graded} checks on trials: ${summary.yes} yes, ${summary.no} no, ${summary.unknown} unknown${summary.scored === undefined ? "" : `, ${summary.scored} scored`}${summary.notApplicable === undefined ? "" : `, ${summary.notApplicable} not applying`}, in ${summary.verdicts} new verdicts. ${summary.alreadyStored} were graded already.`,
  ];
  if (config.measurements !== null) {
    lines.push(
      `Stored ${summary.measurements} measurements from the ${config.measurements} stage.`,
    );
  }
  for (const problem of summary.problems) {
    lines.push(`Not measured: ${problem}`);
  }
  for (const judge of summary.judges) {
    lines.push(
      `Check ${judge.check}: ${judge.status}${judge.refused ? ". Not graded until its judge passes." : "."}`,
    );
  }
  if (summary.usage.calls > 0) {
    lines.push(usageLine(summary.usage));
  }
  if (summary.limit !== null) {
    lines.push(limitLine(summary.limit));
  }
  return `${lines.join("\n")}\n`;
}

function usageLine(usage: GradeSummary["usage"]): string {
  const tokens =
    usage.tokensUnknown === usage.calls
      ? "tokens unknown"
      : `${usage.inputTokens} input and ${usage.outputTokens} output tokens${usage.tokensUnknown > 0 ? ` (unknown on ${usage.tokensUnknown})` : ""}`;
  const cost =
    usage.costUnknown === usage.calls
      ? "cost unknown"
      : `$${usage.costUsd.toFixed(4)}${usage.costUnknown > 0 ? ` (unknown on ${usage.costUnknown})` : ""}`;
  return `Judge calls: ${usage.calls}, ${tokens}, ${cost}.`;
}

function limitLine(limit: { readonly check: string; readonly message: string }): string {
  return `Paused: the judge for check ${limit.check} hit a usage limit: ${limit.message}. What was graded is stored and nothing was marked unknown for it. Run the same command again once the limit resets.`;
}

/**
 * Runs the judge check for every judged check that names known-answer items, under the run
 * lock. A judge already checked on the same items is not asked again.
 */
const NOT_NEEDED = "judge not needed: its check applies to no case";

async function calibrateCommand(
  flags: ReadonlySet<string>,
  options: CliOptions,
): Promise<CliResult> {
  const project = options.cwd;
  const { config } = loadProject(project, options.split);
  const configured = config.checks.filter(isJudge);
  if (configured.length === 0) {
    return {
      exitCode: EXIT_OK,
      stdout: 'No judged checks. A check with by = "judge" names a route and a question.\n',
      stderr: "",
    };
  }
  const lock = takeRunLock(join(project, STORE_DIR));
  try {
    const store = new Store(join(project, STORE_DIR));
    const results: {
      check: string;
      result: CalibrateResult | { readonly kind: "not needed" };
      status: string;
    }[] = [];
    const before = new Set(store.list("usage").map((entry) => entry.key));
    try {
      // A judge whose check applies to no case that can be asked about is not checked.
      const trials = store.list("trial").map((entry) => entry.record);
      for (const check of configured) {
        if (!judgeNeeded(check, config, trials)) {
          results.push({ check: check.name, result: { kind: "not needed" }, status: NOT_NEEDED });
          continue;
        }
        const result = await calibrate(
          check,
          store,
          options.routes ?? defaultRouteMaker,
          options.stop,
        );
        results.push({ check: check.name, result, status: statusText(judgeStatus(check, store)) });
        if (result.kind === "limit" || result.kind === "stopped") {
          break;
        }
      }
      const spent = usageTotals(
        store
          .list("usage")
          .filter((entry) => !before.has(entry.key))
          .map((entry) => entry.record),
      );
      const lines: string[] = [];
      for (const { check, result, status } of results) {
        if (result.kind === "not needed") {
          lines.push(`Check ${check}: ${status}.`);
        } else if (result.kind === "checked") {
          lines.push(`Check ${check}: ${status}${result.fresh ? "." : ", stored before."}`);
        } else if (result.kind === "limit") {
          lines.push(limitLine({ check, message: result.message }));
        } else if (result.kind === "stopped") {
          lines.push(`Check ${check}: stopped.`);
        } else {
          lines.push(`Check ${check}: not checked: ${result.reason}.`);
        }
      }
      if (spent.calls > 0) {
        lines.push(usageLine(spent));
      }
      const kinds = results.map((entry) => entry.result);
      const exitCode = kinds.some((result) => result.kind === "limit")
        ? EXIT_LIMITED
        : options.stop?.aborted
          ? EXIT_STOPPED
          : kinds.every(
                (result) =>
                  result.kind === "not needed" ||
                  (result.kind === "checked" && result.record.passed),
              )
            ? EXIT_OK
            : EXIT_TRIALS_FAILED;
      const stdout = flags.has("--json")
        ? `${JSON.stringify({ judges: results, usage: spent }, null, 2)}\n`
        : `${lines.join("\n")}\n`;
      return { exitCode, stdout, stderr: "" };
    } finally {
      store.close();
    }
  } finally {
    lock.release();
  }
}

async function gradeCommand(flags: ReadonlySet<string>, options: CliOptions): Promise<CliResult> {
  const project = options.cwd;
  const { config } = loadProject(project, options.split);
  // The same lock as run --go, so grading never reads a trial that is half written by a run
  // and two grades never answer the same check twice.
  const lock = takeRunLock(join(project, STORE_DIR));
  try {
    const store = new Store(join(project, STORE_DIR));
    let summary: GradeSummary;
    try {
      summary = await grade(config, project, store, options.stop, options.routes);
    } finally {
      store.close();
    }
    const stdout = flags.has("--json")
      ? `${JSON.stringify(summary, null, 2)}\n`
      : gradeText(summary, config);
    markLimit(project, summary.limit);
    if (summary.limit !== null) {
      return { exitCode: EXIT_LIMITED, stdout, stderr: `molabel: ${limitLine(summary.limit)}\n` };
    }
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

/** Stores an import file's verdicts under the run lock, so no run or grade reads it half done. */
function importCommand(file: string, flags: ReadonlySet<string>, options: CliOptions): CliResult {
  const project = options.cwd;
  const { config } = loadProject(project, options.split);
  let text: string;
  try {
    text = readFileSync(isAbsolute(file) ? file : join(project, file), "utf8");
  } catch {
    return {
      exitCode: EXIT_USAGE,
      stdout: "",
      stderr: `molabel: cannot read ${file}
`,
    };
  }
  const lock = takeRunLock(join(project, STORE_DIR));
  try {
    const store = new Store(join(project, STORE_DIR));
    let summary: ImportSummary;
    try {
      summary = importVerdicts(config, store, file, text);
    } finally {
      store.close();
    }
    const stdout = flags.has("--json")
      ? `${JSON.stringify(summary, null, 2)}
`
      : importText(summary);
    return { exitCode: EXIT_OK, stdout, stderr: "" };
  } finally {
    lock.release();
  }
}

function importText(summary: ImportSummary): string {
  const from = summary.sources
    .map((entry) => `${entry.trials} trials from ${entry.source}`)
    .join(", ");
  const stored =
    summary.stored.trials === 0 && summary.stored.verdicts === 0
      ? "nothing new to store: every row was imported before"
      : `stored ${summary.stored.trials} imported trials and ${summary.stored.verdicts} verdicts`;
  return `Read ${summary.rows} rows: ${from}; ${stored}. MoLabel ran none of these trials, and grade never grades them.
Next: molabel report
`;
}

/**
 * Keeps the usage limit a grade stopped at for `status`, and clears it when a grade ends
 * without one. A grade stopped by Ctrl+C leaves it as it was.
 */
function markLimit(project: string, limit: GradeSummary["limit"]): void {
  const file = join(project, STORE_DIR, LIMIT_FILE);
  if (limit === null) {
    rmSync(file, { force: true });
    return;
  }
  const mark: LimitMark = { ...limit, at: new Date().toISOString() };
  writeFileSync(file, `${JSON.stringify(mark)}\n`);
}

function readLimit(project: string): LimitMark | null {
  try {
    return JSON.parse(readFileSync(join(project, STORE_DIR, LIMIT_FILE), "utf8")) as LimitMark;
  } catch {
    return null;
  }
}

/**
 * Writes each person check's settled answers to a gold file. Reads only the store, writes only
 * those files, and writes the same bytes when nothing new was answered.
 */
function goldCommand(values: ReadonlyMap<string, string>, options: CliOptions): CliResult {
  const project = options.cwd;
  const { config } = loadProject(project, options.split);
  const name = values.get("--check");
  const people = config.checks
    .filter(isPerson)
    .filter((check) => name === undefined || check.name === name);
  if (people.length === 0) {
    return usageError(
      name === undefined ? "no check is for a person" : `${name} is not a person check`,
    );
  }
  const out = values.get("--out");
  if (out !== undefined && people.length > 1) {
    return usageError("--out writes one file; name its check with --check");
  }
  const lines: string[] = [];
  withStoredRecords(project, (store) => {
    for (const check of people) {
      const gold = store === null ? [] : goldLines(config, store, check);
      const file =
        out === undefined
          ? join(project, "gold", `${check.name}.jsonl`)
          : isAbsolute(out)
            ? out
            : join(project, out);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, goldText(gold));
      lines.push(`Wrote ${gold.length} settled answers of check ${check.name} to ${file}.`);
    }
  });
  return { exitCode: EXIT_OK, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

/** Who is reviewing: --reviewer, else MOLABEL_REVIEWER, else the system user name. */
function reviewerName(given: string | undefined, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.MOLABEL_REVIEWER;
  if (given !== undefined) {
    return given;
  }
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  try {
    return userInfo().username;
  } catch {
    return "reviewer";
  }
}

/** Opens a URL in the default browser, without a shell. */
function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  spawn(command, args, { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

/**
 * Serves the review page under the run lock until the page closes it, --limit answers are
 * stored, or Ctrl+C. It prints the address, with the token after the "#", through progress.
 */
async function reviewCommand(
  values: ReadonlyMap<string, string>,
  flags: ReadonlySet<string>,
  options: CliOptions,
): Promise<CliResult> {
  const project = options.cwd;
  const { config } = loadProject(project, options.split);
  const env = options.env ?? process.env;
  const number = (flag: string): number | null | string => {
    const text = values.get(flag);
    if (text === undefined) {
      return null;
    }
    const value = Number(text);
    return Number.isInteger(value) && value >= 0 ? value : `${flag} needs a whole number`;
  };
  const seed = number("--seed");
  const limit = number("--limit");
  if (typeof seed === "string" || typeof limit === "string") {
    return usageError((typeof seed === "string" ? seed : limit) as string);
  }
  if (!config.checks.some((check) => check.test.type === "person")) {
    return {
      exitCode: EXIT_OK,
      stdout: 'No check is for a person. Add by = "person" to a check to review it.\n',
      stderr: "",
    };
  }
  if (config.people === "none") {
    return {
      exitCode: EXIT_OK,
      stdout: 'people = "none", so every person check is skipped and there is nothing to review.\n',
      stderr: "",
    };
  }
  const lock = takeRunLock(join(project, STORE_DIR));
  try {
    const store = new Store(join(project, STORE_DIR));
    try {
      const session = await startReview({
        config,
        store,
        reviewer: reviewerName(values.get("--reviewer"), env),
        ...(seed === null ? {} : { seed }),
        limit,
        log: (line) => options.progress?.(line),
        ...(options.stop === undefined ? {} : { stop: options.stop }),
      });
      if (session.total === 0) {
        await session.close();
        return {
          exitCode: EXIT_OK,
          stdout:
            "Nothing to review: no finished trial has an output for a person check. Run molabel run --go first.\n",
          stderr: "",
        };
      }
      options.progress?.(`Review ${session.total} items at ${session.url}`);
      options.onReview?.(session);
      if (flags.has("--open")) {
        openBrowser(session.url);
      }
      const ended = await session.ended;
      const stdout = `Stored ${ended.answered} answers (${ended.why === "limit" ? "reached --limit" : ended.why === "closed" ? "closed from the page" : "stopped"}). Seed ${session.seed}. Next: molabel status\n`;
      return { exitCode: ended.why === "stopped" ? EXIT_STOPPED : EXIT_OK, stdout, stderr: "" };
    } finally {
      store.close();
    }
  } finally {
    lock.release();
  }
}

/** Writes the starter config. Refuses, writing nothing, when one is there already. */
function initCommand(flags: ReadonlySet<string>, options: CliOptions): CliResult {
  try {
    const result = init(options.cwd);
    const stdout = flags.has("--json")
      ? `${JSON.stringify(result, null, 2)}
`
      : initText(result);
    return { exitCode: EXIT_OK, stdout, stderr: "" };
  } catch (error) {
    if (error instanceof InitRefused) {
      return {
        exitCode: EXIT_USAGE,
        stdout: "",
        stderr: `molabel: ${error.message}
`,
      };
    }
    throw error;
  }
}

/**
 * What stands between the project and a final decision. It only reads: it takes no lock,
 * stores nothing, and asks no model, reading route readiness from doctor's cache.
 */
function statusCommand(flags: ReadonlySet<string>, options: CliOptions): CliResult {
  const project = options.cwd;
  let status: Status;
  try {
    const { config, tree } = loadProject(project, options.split);
    const env = options.env ?? process.env;
    status = withStoredRecords(project, (store) =>
      projectStatus({
        config,
        store,
        report: makeReport(config, store),
        doctor: cachedDoctor(routesToCheck(config.routes, DEFAULT_ROUTES), env),
        limit: readLimit(project),
        hashed: tree !== null,
      }),
    );
  } catch (error) {
    if (!(error instanceof LineError)) {
      throw error;
    }
    status = configStatus(!existsSync(join(project, CONFIG_FILE)), error.message);
  }
  const stdout = flags.has("--json")
    ? `${JSON.stringify(status, null, 2)}\n`
    : blockersText(status);
  return { exitCode: status.final ? EXIT_OK : EXIT_BLOCKED, stdout, stderr: "" };
}

/**
 * Fails on a final "worse" that is not weak, with exit code 3, as `report` does. Unlike
 * `report`, it stores nothing, and with --strict it also fails, with exit code 6, when a
 * claim's evaluation did not complete.
 */
function gateCommand(flags: ReadonlySet<string>, options: CliOptions): CliResult {
  const { config } = loadProject(options.cwd, options.split);
  const strict = flags.has("--strict");
  const report = withStoredRecords(options.cwd, (store) => makeReport(config, store));
  const result = gate(report, strict);
  const worse = result.claims.some((claim, index) => {
    const decision = report.claims.list[index]?.decision;
    return claim.fails && decision?.state === "decided" && decision.result === "worse";
  });
  const exitCode = result.passed ? EXIT_OK : worse ? EXIT_REGRESSION : EXIT_GATE_INCOMPLETE;
  const lines = [
    result.claims.length === 0
      ? `No claims are declared${strict ? ", so a strict gate fails" : ""}.`
      : `Gate${strict ? " (strict)" : ""}: ${result.passed ? "passed" : "failed"}.`,
    ...result.claims.map(
      (claim) => `  ${claim.fails ? "FAIL" : "ok  "} ${claim.name}: ${claim.line}`,
    ),
  ];
  const stdout = flags.has("--json")
    ? `${JSON.stringify({ strict, ...result }, null, 2)}\n`
    : `${lines.join("\n")}\n`;
  return { exitCode, stdout, stderr: "" };
}

/** Each stored record on one line, with its kind and key, in the store's order. */
/**
 * The store's records of one split: every record, except those of another split's cases,
 * which are its case records, its trials, the outputs and verdicts only those trials have,
 * their measurements and discards, and the plans, runs and looks of plans with such cases.
 */
function exportLines(store: Store | null, split: string): string {
  if (store === null) {
    return "";
  }
  const all = store.all();
  const otherCases = new Set(
    all
      .filter((entry) => entry.record.kind === "case" && (entry.record.split ?? PRACTICE) !== split)
      .map((entry) => entry.key),
  );
  const trialOf = (entry: (typeof all)[number]) =>
    entry.record.kind === "trial" ? entry.record : null;
  const otherTrials = new Set<string>();
  const keptOutputs = new Set<string>();
  const otherOutputs = new Set<string>();
  for (const entry of all) {
    const trial = trialOf(entry);
    if (trial === null) {
      continue;
    }
    const outputs = trial.stages.map((stage) => stage.output);
    if (otherCases.has(trial.case)) {
      otherTrials.add(entry.key);
      for (const output of outputs) {
        otherOutputs.add(output);
      }
    } else {
      for (const output of outputs) {
        keptOutputs.add(output);
      }
    }
  }
  const onlyOther = (output: string) => otherOutputs.has(output) && !keptOutputs.has(output);
  const otherPlans = new Set(
    all
      .filter(
        (entry) =>
          entry.record.kind === "plan" &&
          entry.record.slots.some((slot) => otherCases.has(slot.case)),
      )
      .map((entry) => entry.key),
  );
  const leaves = (entry: (typeof all)[number]): boolean => {
    const record = entry.record;
    switch (record.kind) {
      case "case":
        return otherCases.has(entry.key);
      case "trial":
        return otherTrials.has(entry.key);
      case "output":
        return onlyOther(entry.key);
      case "verdict":
        return record.outputs.length === 0
          ? record.context !== null && otherTrials.has(record.context)
          : record.outputs.every(onlyOther);
      case "measurement":
      case "discard":
        return otherTrials.has(record.trial);
      case "plan":
        return otherPlans.has(entry.key);
      case "run":
      case "decision":
        return otherPlans.has(record.plan);
      default:
        return false;
    }
  };
  return all
    .filter((entry) => !leaves(entry))
    .map(
      (entry) =>
        `${JSON.stringify({ kind: entry.record.kind, key: entry.key, record: entry.record })}\n`,
    )
    .join("");
}

/** The report as Markdown for a pull request: each claim's result, then the full report. */
function reportMarkdown(report: Report, config: Config): string {
  const lines = ["## MoLabel report", ""];
  if (report.claims.list.length === 0) {
    lines.push("No claims are declared.");
  }
  for (const claim of report.claims.list) {
    lines.push(`- **${claim.name}**: ${claimHeadline(claim, report)}`);
  }
  lines.push(
    "",
    "<details><summary>Full report</summary>",
    "",
    "```text",
    reportText(report, config).trimEnd(),
    "```",
    "",
    "</details>",
  );
  return `${lines.join("\n")}\n`;
}

/** Writes the store as JSON Lines, or the report as Markdown, to stdout or a file. Only reads. */
function exportCommand(
  flags: ReadonlySet<string>,
  out: string | null,
  options: CliOptions,
): CliResult {
  let text: string;
  if (flags.has("--markdown")) {
    const { config } = loadProject(options.cwd, options.split);
    text = withStoredRecords(options.cwd, (store) =>
      reportMarkdown(makeReport(config, store), config),
    );
  } else {
    // Read the config only for its split, so a project without variants can still export.
    const split = options.split ?? PRACTICE;
    text = withStoredRecords(options.cwd, (store) => exportLines(store, split));
  }
  if (out === null) {
    return { exitCode: EXIT_OK, stdout: text, stderr: "" };
  }
  const file = isAbsolute(out) ? out : join(options.cwd, out);
  writeFileSync(file, text);
  return { exitCode: EXIT_OK, stdout: `Wrote ${file}.\n`, stderr: "" };
}

/** Whether a claim's final result is "worse" and not weak. */
function regressed(report: Report): boolean {
  return report.claims.list.some(
    (claim) =>
      claim.decision.state === "decided" &&
      claim.decision.result === "worse" &&
      !claim.decision.weak,
  );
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
  const { config } = loadProject(options.cwd, options.split);
  let unrecorded: string | undefined;
  const report = withStoredRecords(options.cwd, (store) => {
    const first = makeReport(config, store);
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
      return makeReport(config, store);
    } finally {
      lock.release();
    }
  });
  const { toRecord, ...shown } = report;
  const stdout = flags.has("--json")
    ? `${JSON.stringify({ ...shown, unrecorded: toRecord.length }, null, 2)}\n`
    : reportText(report, config, { unrecorded });
  return { exitCode: regressed(report) ? EXIT_REGRESSION : EXIT_OK, stdout, stderr: "" };
}

/** The name `compare` gives the working tree's side. A git ref cannot hold a space. */
export const WORKING_TREE = "working tree";

function variantOn(name: string, settings: Json, tree: Hash): Variant {
  const record: VariantRecord = { v: RECORD_VERSION, kind: "variant", name, settings, tree };
  return { name, record, key: keyOf(record) };
}

/** One claim per check: the working tree against the ref, with no thresholds. */
function compareClaims(config: Config, ref: string): { claims: Claim[]; hash: Hash } {
  const read = config.checks.map((check) => ({
    name: check.name,
    text: `The working tree against ${ref} on ${check.name}`,
    measure: check.name,
    left: WORKING_TREE,
    right: ref,
    improveBy: 0,
    regressBy: 0,
  }));
  const hash = hashJson(read);
  return {
    hash,
    claims: read.map(({ name, ...claim }) => ({
      name,
      record: { v: RECORD_VERSION, kind: "claim", ...claim, claimsFile: hash },
    })),
  };
}

/**
 * Compare runs both sides with the working tree's run command, stages, cases and checks, so
 * they share one evaluation hash and the decision is never refused for unlike runs. This
 * says so when the ref's own molabel.toml would have run it differently, or it has none.
 */
function refConfigNote(worktree: Worktree, config: Config, ref: string): string | null {
  const own = "both sides run with the working tree's run command, stages, cases and checks";
  let text: string;
  try {
    text = readFileSync(join(worktree.project, CONFIG_FILE), "utf8");
  } catch {
    return `${ref} has no ${CONFIG_FILE}; ${own}.`;
  }
  try {
    const { root } = parseToml(text, CONFIG_FILE);
    const ours: [string, readonly string[]][] = [
      ["run", config.run],
      ["stages", config.stages],
    ];
    const differences = ours
      .filter(([key, value]) => JSON.stringify(root[key]) !== JSON.stringify(value))
      .map(([key]) => `${key} ${JSON.stringify(root[key] ?? null)}`);
    return differences.length === 0
      ? null
      : `${ref}'s ${CONFIG_FILE} has ${differences.join(" and ")}; ${own}. If the code at ${ref} needs its own command, its trials fail and say why.`;
  } catch (error) {
    return `${ref}'s ${CONFIG_FILE} cannot be read (${(error as Error).message}); ${own}.`;
  }
}

function dependencyText(worktree: Worktree): string {
  const deps = worktree.dependencies;
  const how =
    deps.how === "linked"
      ? `${deps.folders.join(", ")} linked from the main checkout`
      : deps.how === "none"
        ? "nothing installed, as molabel.toml sets neither setup nor link"
        : deps.how;
  return worktree.linkProblem === null ? how : `${how}; not linked, as ${worktree.linkProblem}`;
}

/**
 * `molabel compare <ref>`. The working tree runs in place and the ref runs in a worktree kept
 * in the per-user worktrees folder, outside the repository. Both run the working tree's cases and checks. The missing
 * trials run, both sides are graded, and each check is decided as the working tree against
 * the ref, by the same rule as `report`. It holds the run lock throughout.
 */
async function compareCommand(
  ref: string,
  variantName: string | null,
  flags: ReadonlySet<string>,
  options: CliOptions,
): Promise<CliResult> {
  const project = options.cwd;
  const loaded = loadConfig(project, options.split);
  const repo = findRepo(project);
  if (repo === null) {
    return usageError(
      `compare needs a git repository; ${project} is not in one, or git cannot start`,
    );
  }
  let settings: Json = {};
  if (variantName !== null) {
    const named = loaded.variants.find((variant) => variant.name === variantName);
    if (named === undefined) {
      return usageError(`--variant ${variantName} names no [variants.<name>] table`);
    }
    settings = named.record.settings;
  }
  const lock = takeRunLock(join(project, STORE_DIR));
  try {
    const target = resolveRef(repo, ref);
    const before = workingTreeHash(project, repo, loaded.inputs, gradingFiles(loaded));
    const working = variantOn(WORKING_TREE, settings, before);
    // The ref's tree, without molabel.toml and the cases file, as the working tree's is hashed.
    const refTree = commitTreeHash(
      project,
      repo,
      target.commit,
      loaded.inputs,
      gradingFiles(loaded),
    );
    const other = variantOn(ref, settings, refTree);
    const lines = [
      `Comparing the working tree (tree ${before.slice(0, 12)}) with ${ref} (commit ${target.commit.slice(0, 12)}, tree ${refTree.slice(0, 12)}).`,
    ];
    if (working.key === other.key) {
      lines.push(`The working tree has the same files as ${ref}, so there is nothing to compare.`);
      const facts = {
        ref,
        commit: target.commit,
        trees: { working: before, ref: refTree },
        identical: true,
        ran: { working: 0, ref: 0 },
      };
      const stdout = flags.has("--json")
        ? `${JSON.stringify(facts, null, 2)}\n`
        : `${lines.join("\n")}\n`;
      return { exitCode: EXIT_OK, stdout, stderr: "" };
    }
    const worktree = await prepareWorktree({
      repo,
      project,
      store: join(project, STORE_DIR),
      home: worktreesHome(),
      ref,
      commit: target.commit,
      setup: loaded.setup,
      link: loaded.link,
      stop: options.stop,
    });
    lines.push(
      `Worktree for ${ref}: ${worktree.folder}, ${worktree.made ? "made now" : "reused"}; ${dependencyText(worktree)}.`,
      ...worktree.notes.map((left) => `Left alone: ${left}.`),
    );
    const { projectProblem } = worktree;
    if (projectProblem !== null) {
      lines.push(`${ref}'s trials fail without running: ${projectProblem}.`);
    }
    const note = projectProblem === null ? refConfigNote(worktree, loaded, ref) : null;
    if (note !== null) {
      lines.push(note);
    }
    const claims = compareClaims(loaded, ref);
    const config: Config = {
      ...loaded,
      variants: [working, other],
      claims: claims.claims,
      claimsFile: claims.hash,
    };
    const failureNote =
      worktree.dependencies.how === "none" && projectProblem === null
        ? `it ran in a fresh git worktree of ${ref}, where nothing is installed; molabel.toml sets neither setup nor link`
        : null;
    const json = flags.has("--json");
    const store = new Store(join(project, STORE_DIR));
    try {
      const plan = makePlan(
        config,
        store.list("trial").map((entry) => entry.record),
        { discarded: discardedTrials(store) },
      );
      lines.push(trialCountsText(plan));
      const workingTrials: TrialRecord[] = [];
      let stored = 0;
      const ran = await runPlan(
        plan,
        config,
        (variant) =>
          variant.key === other.key
            ? { project: worktree.project, failureNote, cannotRun: projectProblem }
            : { project, failureNote: null },
        store,
        (trial, task) => {
          stored += 1;
          if (task.variant.key === working.key) {
            workingTrials.push(trial);
          }
          options.progress?.(
            progressLine(stored, plan, trial, task.variant.name, task.case.record.id),
          );
        },
        options.stop,
      );
      lines.push(
        `Ran ${ran.ran} trials (${WORKING_TREE} ${workingTrials.length}, ${ref} ${ran.ran - workingTrials.length}): ${ran.complete} complete, ${ran.partial} partial, ${ran.failed} failed`,
      );
      const changed =
        workingTrials.length === 0
          ? null
          : discardIfChanged(store, project, repo, loaded, before, workingTrials);
      const facts = {
        ref,
        commit: target.commit,
        trees: { working: before, ref: refTree },
        identical: false,
        worktree: {
          folder: worktree.folder,
          made: worktree.made,
          dependencies: worktree.dependencies,
          linkProblem: worktree.linkProblem,
          projectProblem,
          notes: worktree.notes,
        },
        note,
        plan: planFacts(plan, ran),
        ran: { working: workingTrials.length, ref: ran.ran - workingTrials.length },
        discarded: changed === null ? 0 : workingTrials.length,
      };
      const early = (exitCode: number, stderr: string): CliResult => ({
        exitCode,
        stdout: json ? `${JSON.stringify(facts, null, 2)}\n` : `${lines.join("\n")}\n`,
        stderr,
      });
      if (options.stop?.aborted) {
        return early(
          EXIT_STOPPED,
          `molabel: stopped after storing ${ran.ran} trials. Run the same command to resume.\n`,
        );
      }
      if (changed !== null) {
        lines.push(changed);
        return early(EXIT_TRIALS_FAILED, `molabel: ${changed}\n`);
      }
      const graded = await grade(config, project, store, options.stop, options.routes);
      // One line per problem trial, so the count grows with the trials.
      for (const line of gradeText(graded, config).trimEnd().split("\n")) {
        lines.push(line);
      }
      markLimit(project, graded.limit);
      if (graded.limit !== null) {
        return early(EXIT_LIMITED, `molabel: ${limitLine(graded.limit)}\n`);
      }
      if (options.stop?.aborted) {
        return early(EXIT_STOPPED, "molabel: stopped while grading. Run the same command again.\n");
      }
      // The run lock is held already, so the looks this report reaches are stored at once.
      let report = makeReport(config, store);
      if (report.toRecord.length > 0) {
        store.commit({ records: report.toRecord });
        report = makeReport(config, store);
      }
      // Compare makes its own claims, so "claims changed since the run started" means nothing.
      report = { ...report, claims: { ...report.claims, changed: false } };
      const { toRecord, ...shown } = report;
      const exitCode = regressed(report)
        ? EXIT_REGRESSION
        : ran.failed > 0
          ? EXIT_TRIALS_FAILED
          : EXIT_OK;
      const stdout = json
        ? `${JSON.stringify({ ...facts, grade: graded, report: shown }, null, 2)}\n`
        : `${lines.join("\n")}\n\n${reportText(report, config)}`;
      return { exitCode, stdout, stderr: "" };
    } finally {
      store.close();
    }
  } finally {
    lock.release();
  }
}

/**
 * `molabel clean`: removes the worktrees compare made and recorded for this project, and
 * names every folder it leaves alone. The store is not touched.
 */
function cleanCommand(options: CliOptions): CliResult {
  const project = options.cwd;
  const repo = findRepo(project);
  if (repo === null) {
    return {
      exitCode: EXIT_OK,
      stdout: "Not in a git repository, so there are no worktrees to remove.\n",
      stderr: "",
    };
  }
  const lock = takeRunLock(join(project, STORE_DIR));
  try {
    const { removed, left } = removeWorktrees({
      repo,
      project,
      store: join(project, STORE_DIR),
      home: worktreesHome(),
    });
    const lines = [
      removed.length === 0
        ? "No worktrees to remove."
        : `Removed ${removed.length === 1 ? "1 worktree" : `${removed.length} worktrees`}: ${removed.join(", ")}. The store is unchanged.`,
    ];
    if (left.length > 0) {
      lines.push("Left alone:", ...left.map((line) => `  ${line}`));
    }
    return { exitCode: EXIT_OK, stdout: `${lines.join("\n")}\n`, stderr: "" };
  } finally {
    lock.release();
  }
}

/**
 * Checks the routes molabel.toml names, if any, and the default ones. Exits 1 when no route is
 * ready. Needs no other setting in molabel.toml.
 */
async function doctorCommand(flags: ReadonlySet<string>, options: CliOptions): Promise<CliResult> {
  const routes = routesToCheck(projectRoutes(options.cwd), DEFAULT_ROUTES);
  const result = await doctor({
    routes,
    fresh: flags.has("--fresh"),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const exitCode = result.rows.some((row) => row.status === "ready") ? EXIT_OK : EXIT_TRIALS_FAILED;
  const stdout = flags.has("--json")
    ? `${JSON.stringify(result, null, 2)}
`
    : doctorText(result);
  return { exitCode, stdout, stderr: "" };
}

/** Splits `compare` arguments into the ref, the variant `--variant` names, and the flags. */
function compareArguments(
  rest: readonly string[],
): { ref: string; variant: string | null; flags: Set<string> } | string {
  let ref: string | null = null;
  let variant: string | null = null;
  const flags = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index] as string;
    if (argument === "--variant") {
      const name = rest[index + 1];
      if (name === undefined) {
        return "--variant needs a variant name";
      }
      variant = name;
      index += 1;
    } else if (FLAGS.compare?.has(argument)) {
      flags.add(argument);
    } else if (argument.startsWith("-") || ref !== null) {
      return `unknown argument ${argument}`;
    } else {
      ref = argument;
    }
  }
  return ref === null ? "compare needs a git ref, such as main or HEAD~1" : { ref, variant, flags };
}

/**
 * Lets a command work on a split, or says why not: a sealed split opens only when the command
 * names it and passes `--unseal`, and each such opening is stored with the command and the
 * time; `--unseal` on an open split is refused, so it never becomes a habit.
 */
function openSplit(
  command: string,
  split: string,
  unseal: boolean,
  project: string,
): string | null {
  const config = loadConfig(project, split);
  const access = config.splits.get(split);
  if (access !== "sealed") {
    return unseal ? `split ${split} is open, so --unseal has nothing to open` : null;
  }
  if (!unseal) {
    return `split ${split} is sealed: it is kept for a final check, and a person decides when to open it. To open it, run the command with --split ${split} --unseal; each opening is recorded`;
  }
  mkdirSync(join(project, STORE_DIR), { recursive: true });
  const store = new Store(join(project, STORE_DIR));
  try {
    store.commit({
      records: [
        { v: RECORD_VERSION, kind: "unseal", split, command, at: new Date().toISOString() },
      ],
    });
  } finally {
    store.close();
  }
  return null;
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
  let split: string | undefined;
  let unseal = false;
  if (SPLIT_COMMANDS.has(first)) {
    const at = rest.indexOf("--split");
    if (at !== -1) {
      const value = rest[at + 1];
      if (value === undefined || value.startsWith("-")) {
        return usageError("--split needs the name of a split");
      }
      split = value;
      rest.splice(at, 2);
    }
    const sealedFlag = rest.indexOf("--unseal");
    if (sealedFlag !== -1) {
      unseal = true;
      rest.splice(sealedFlag, 1);
    }
  }
  const compare = first === "compare" ? compareArguments(rest) : null;
  // import takes its file as the first argument.
  const importFile = first === "import" ? (rest[0] ?? null) : null;
  if (first === "import") {
    if (importFile === null || importFile.startsWith("-")) {
      return usageError("import needs the file to import");
    }
    rest.shift();
  }
  if (typeof compare === "string") {
    return usageError(compare);
  }
  // Flags that take a value, except compare's, which compareArguments reads.
  const values = new Map<string, string>();
  for (const flag of first === "compare" ? [] : (VALUE_FLAGS[first] ?? [])) {
    const at = rest.indexOf(flag);
    if (at === -1) {
      continue;
    }
    const value = rest[at + 1];
    if (value === undefined || value.startsWith("-")) {
      return usageError(`${flag} needs a value`);
    }
    values.set(flag, value);
    rest.splice(at, 2);
  }
  const out = values.get("--out") ?? null;
  const unknown = compare === null ? rest.find((flag) => !allowed.has(flag)) : undefined;
  if (unknown !== undefined) {
    return usageError(`unknown argument ${unknown}`);
  }
  const flags = new Set(rest);
  try {
    if (split !== undefined || unseal) {
      const opened = openSplit(first, split ?? PRACTICE, unseal, options.cwd);
      if (opened !== null) {
        return { exitCode: EXIT_USAGE, stdout: "", stderr: `molabel: ${opened}\n` };
      }
      options = { ...options, split: split ?? PRACTICE };
    }
    if (compare !== null) {
      return await compareCommand(compare.ref, compare.variant, compare.flags, options);
    }
    if (first === "gold") {
      return goldCommand(values, options);
    }
    if (first === "review") {
      return await reviewCommand(values, flags, options);
    }
    if (first === "init") {
      return initCommand(flags, options);
    }
    if (first === "status") {
      return statusCommand(flags, options);
    }
    if (first === "gate") {
      return gateCommand(flags, options);
    }
    if (first === "export") {
      return exportCommand(flags, out, options);
    }
    if (first === "calibrate") {
      return await calibrateCommand(flags, options);
    }
    if (first === "doctor") {
      return await doctorCommand(flags, options);
    }
    if (first === "clean") {
      return cleanCommand(options);
    }
    if (first === "grade") {
      return await gradeCommand(flags, options);
    }
    if (importFile !== null) {
      return importCommand(importFile, flags, options);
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
    if (error instanceof GitError) {
      return { exitCode: EXIT_USAGE, stdout: "", stderr: `molabel: ${error.message}\n` };
    }
    if (error instanceof WorktreeError) {
      return { exitCode: EXIT_TRIALS_FAILED, stdout: "", stderr: `molabel: ${error.message}\n` };
    }
    if (error instanceof StoreFolderError) {
      return {
        exitCode: EXIT_TRIALS_FAILED,
        stdout: "",
        stderr: `molabel: ${error.message}
`,
      };
    }
    if (error instanceof SetupError) {
      return { exitCode: EXIT_TRIALS_FAILED, stdout: "", stderr: `molabel: ${error.message}\n` };
    }
    throw error;
  }
}
