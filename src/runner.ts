import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, OWN_MEASUREMENT, PROJECT_PLACEHOLDER, type Variant } from "./config.ts";
import type { Plan, Task } from "./plan.ts";
import {
  canonicalJson,
  type Hash,
  hashText,
  keyOf,
  type MeasurementRecord,
  type OutputRecord,
  RECORD_VERSION,
  type RunRecord,
  type TrialRecord,
  type TrialStage,
  type TrialStatus,
} from "./records.ts";
import type { Store } from "./store.ts";

const STDERR_TAIL = 2000;
/** The most stdout a command may print when it is read. More than this ends the command. */
const STDOUT_LIMIT = 8 * 1024 * 1024;
/** How long to wait for stderr to close after a command's tree is ended. */
const END_GRACE_MS = 2000;
/** How long the Windows helper that ends a process tree may take before it is given up on. */
const TREE_HELPER_DEADLINE_MS = 5_000;

/** The wall-clock time of a trial's command, in seconds, recorded by molabel itself. */
export const WALL_TIME = `${OWN_MEASUREMENT}wall_s`;

export interface TrialResult {
  readonly trial: TrialRecord;
  readonly outputs: readonly { readonly record: OutputRecord; readonly content: Buffer }[];
  readonly measurements: readonly MeasurementRecord[];
}

/** Where a variant's trials run: the folder `{project}` names, and a note for its failures. */
export interface Place {
  readonly project: string;
  /** Added to the reason of a failed trial, such as that a worktree has no dependencies. */
  readonly failureNote: string | null;
  /** When set, no command runs, and each trial fails with this reason. */
  readonly cannotRun?: string | null;
}

export interface RunSummary {
  readonly ran: number;
  readonly complete: number;
  readonly partial: number;
  readonly failed: number;
}

export interface Ended {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly startError: Error | null;
  /** Why molabel ended the command, when it did not end by itself. */
  readonly cut: "timeout" | "stopped" | "overflow" | null;
  readonly stderr: string;
  /** What the command printed, when `io.stdout` asked for it; otherwise empty. */
  readonly stdout: string;
}

/** What a command reads and what of its output is kept. By default its input is closed. */
export interface CommandIo {
  /** Written to the command's input, which is then closed. */
  readonly input?: string;
  /** Keep what the command prints. */
  readonly stdout?: boolean;
}

/** Our environment, minus any MOLABEL_ variable it inherited, plus `extra`. */
export function commandEnvironment(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.toUpperCase().startsWith("MOLABEL_")) {
      env[name] = value;
    }
  }
  return { ...env, ...extra };
}

function trialEnvironment(task: Task, input: string, output: string): NodeJS.ProcessEnv {
  return commandEnvironment({
    MOLABEL_INPUT: input,
    MOLABEL_OUTPUT: output,
    MOLABEL_SETTINGS: canonicalJson(task.variant.record.settings),
    MOLABEL_CASE: task.case.record.id,
    MOLABEL_TRIAL: String(task.n),
    // The stages this case has, as a JSON list: every declared stage, or the case's own.
    MOLABEL_STAGES: JSON.stringify(task.case.stages),
  });
}

/**
 * Ends a command and everything it started, including processes whose parent has already
 * exited. On POSIX the command leads its own process group, so the group is signalled. On
 * Windows there are no groups, so the tree is found by parent process id, keeping only
 * processes created after the command started so that a reused id is not followed.
 */
function endTree(pid: number, startedAt: number): Promise<boolean> {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    return Promise.resolve(true);
  }
  const script = `
$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${startedAt - 100}).UtcDateTime
for ($round = 0; $round -lt 3; $round++) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate |
    Where-Object { $_.CreationDate -and $_.CreationDate.ToUniversalTime() -ge $since })
  $tree = @{ ${pid} = $true }
  do {
    $grew = $false
    foreach ($p in $all) {
      if ($tree.ContainsKey([int]$p.ParentProcessId) -and -not $tree.ContainsKey([int]$p.ProcessId)) {
        $tree[[int]$p.ProcessId] = $true
        $grew = $true
      }
    }
  } while ($grew)
  $live = @($all | Where-Object { $tree.ContainsKey([int]$_.ProcessId) })
  if ($live.Count -eq 0) { break }
  $live | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}`;
  return new Promise((resolve) => {
    const killer = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: "ignore",
      windowsHide: true,
      timeout: TREE_HELPER_DEADLINE_MS,
    });
    // False when the helper could not start, failed, or ran past its deadline.
    killer.once("error", () => resolve(false));
    killer.once("close", (code) => resolve(code === 0));
  });
}

/**
 * Starts a command without a shell and with its input closed, or given `io.input` and then
 * closed. At `timeoutMs`, or when `stop` is aborted, it ends the command and every process it
 * started.
 */
export function runCommand(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  stop: AbortSignal | undefined,
  io: CommandIo = {},
): Promise<Ended> {
  return new Promise((resolve) => {
    const [command, ...args] = argv;
    let stderr = "";
    let stdout = "";
    let cut: Ended["cut"] = null;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    /** Settles once the tree helper is done, after a cut. */
    let treeEnded: Promise<unknown> = Promise.resolve();
    const startedAt = Date.now();
    const child = spawn(command as string, args, {
      cwd,
      env,
      stdio: [io.input === undefined ? "ignore" : "pipe", io.stdout ? "pipe" : "ignore", "pipe"],
      detached: process.platform !== "win32",
    });
    const finish = (ended: Omit<Ended, "cut" | "stderr" | "stdout">): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      stop?.removeEventListener("abort", onStop);
      resolve({ ...ended, cut, stderr, stdout });
    };
    // A process that survives the kill could hold stderr open for ever, so stop waiting.
    const end = (why: "timeout" | "stopped" | "overflow"): void => {
      if (cut !== null || settled) {
        return;
      }
      cut = why;
      // The wait is counted from now, so a slow or hung helper cannot stall the trial.
      grace = setTimeout(() => {
        child.kill("SIGKILL");
        child.stderr?.destroy();
        child.stdout?.destroy();
        finish({ code: null, signal: null, startError: null });
      }, TREE_HELPER_DEADLINE_MS + END_GRACE_MS);
      if (child.pid === undefined) {
        return;
      }
      treeEnded = endTree(child.pid, startedAt).then((ended) => {
        // Without the helper, at least the command itself is ended.
        if (!ended) {
          child.kill("SIGKILL");
        }
      });
    };
    const onStop = (): void => end("stopped");
    const timer = setTimeout(() => end("timeout"), timeoutMs);
    stop?.addEventListener("abort", onStop);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > STDOUT_LIMIT) {
        end("overflow");
      }
    });
    if (io.input !== undefined) {
      // A command that exits without reading its input must not crash molabel.
      child.stdin?.on("error", () => {});
      child.stdin?.end(io.input);
    }
    child.once("error", (error) => finish({ code: null, signal: null, startError: error }));
    // After a cut the command can close before the helper has ended its descendants, which
    // may still hold its folder, so the result waits for the helper too.
    child.once("close", (code, signal) => {
      void treeEnded.then(() => finish({ code, signal, startError: null }));
    });
  });
}

/** Why a command did not succeed, or null when it exited 0. */
export function failureReason(ended: Ended, command: string, timeoutMs: number): string | null {
  if (ended.startError !== null) {
    return `could not start ${command}: ${ended.startError.message}`;
  }
  if (ended.cut === "timeout") {
    return `timed out after ${timeoutMs / 1000} s`;
  }
  if (ended.cut === "overflow") {
    return `printed more than ${STDOUT_LIMIT / 1024 / 1024} MB`;
  }
  if (ended.code === 0) {
    return null;
  }
  const how = ended.code === null ? `ended by ${ended.signal}` : `exited with code ${ended.code}`;
  const lastLine = ended.stderr.trim().split("\n").at(-1)?.trim();
  return lastLine ? `${how}: ${lastLine}` : how;
}

/**
 * Runs one trial. The command starts in an empty folder holding only the case input, with no
 * shell and its input closed. It writes one file per stage, named after the stage, into
 * MOLABEL_OUTPUT. The case key is never written anywhere it can see. Returns null when `stop`
 * ended the command, because a stopped trial says nothing about the variant.
 */
export async function runTrial(
  task: Task,
  config: Config,
  place: Place,
  evaluation: Hash,
  stop?: AbortSignal,
): Promise<TrialResult | null> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-trial-"));
  try {
    const input = join(folder, "input");
    const output = join(folder, "output");
    writeFileSync(input, task.case.input);
    mkdirSync(output);
    const argv = config.run.map((part) => part.replaceAll(PROJECT_PLACEHOLDER, place.project));
    const startedAt = performance.now();
    const cannotRun = place.cannotRun ?? null;
    const ended =
      cannotRun === null
        ? await runCommand(
            argv,
            folder,
            trialEnvironment(task, input, output),
            config.timeoutMs,
            stop,
          )
        : null;
    const seconds = (performance.now() - startedAt) / 1000;
    if (ended?.cut === "stopped") {
      return null;
    }

    let status: TrialStatus = "complete";
    let reason =
      ended === null ? cannotRun : failureReason(ended, argv[0] as string, config.timeoutMs);
    const outputs: { record: OutputRecord; content: Buffer }[] = [];
    const stages: TrialStage[] = [];
    if (reason === null) {
      const written = readdirSync(output, { withFileTypes: true });
      const undeclared = written
        .filter((entry) => !entry.isFile() || !task.case.stages.includes(entry.name))
        .map((entry) => entry.name)
        .sort();
      if (undeclared.length > 0) {
        reason =
          task.case.stages.length === config.stages.length
            ? `wrote undeclared stage ${undeclared.join(", ")}; declared: ${config.stages.join(", ")}`
            : `wrote stage ${undeclared.join(", ")}, which case ${task.case.record.id} does not have; its stages: ${task.case.stages.join(", ")}`;
      } else {
        const missing: string[] = [];
        for (const stage of task.case.stages) {
          if (!written.some((entry) => entry.name === stage)) {
            missing.push(stage);
            continue;
          }
          const content = readFileSync(join(output, stage));
          const record: OutputRecord = {
            v: RECORD_VERSION,
            kind: "output",
            content: hashText(content),
            parent: null,
            locator: null,
          };
          outputs.push({ record, content });
          stages.push({ name: stage, output: keyOf(record) });
        }
        if (missing.length > 0) {
          status = "partial";
          reason = `did not write stage ${missing.join(", ")}`;
        }
      }
    }
    if (reason !== null && status === "complete") {
      status = "failed";
      if (place.failureNote !== null) {
        reason = `${reason} (${place.failureNote})`;
      }
    }
    const trial: TrialRecord = {
      v: RECORD_VERSION,
      kind: "trial",
      ...(task.case.record.split && config.splits.get(task.case.record.split) === "open"
        ? { ranOpenOn: task.case.record.split }
        : {}),
      variant: task.variant.key,
      case: task.case.key,
      n: task.n,
      attempt: task.attempt,
      status,
      stages: status === "failed" ? [] : stages,
      evaluation,
      reason,
    };
    const wall: MeasurementRecord = {
      v: RECORD_VERSION,
      kind: "measurement",
      trial: keyOf(trial),
      name: WALL_TIME,
      value: Math.round(seconds * 1000) / 1000,
    };
    return { trial, outputs: status === "failed" ? [] : outputs, measurements: [wall] };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Saves the plan with its cases, variants and claims, and a run record that fixes the claims
 * in force when the run started. Then runs every task, in the folder `placeOf` gives its
 * variant, with at most
 * `config.concurrency` at once. Each trial is committed by this process as soon as it ends,
 * before the next task starts in its place. When `stop` is aborted, the running commands are
 * ended, their trials are not stored, and no more tasks start.
 */
export async function runPlan(
  plan: Plan,
  config: Config,
  placeOf: (variant: Variant) => Place,
  store: Store,
  onStored: (trial: TrialRecord, task: Task) => void = () => {},
  stop?: AbortSignal,
): Promise<RunSummary> {
  const contents: string[] = [];
  for (const entry of config.cases) {
    contents.push(entry.input);
    if (entry.expected !== null) {
      contents.push(entry.expected);
    }
  }
  store.commit({
    contents,
    records: [
      ...config.cases.map((entry) => entry.record),
      ...config.variants.map((variant) => variant.record),
      ...config.claims.map((claim) => claim.record),
      plan.record,
      {
        v: RECORD_VERSION,
        kind: "run",
        plan: plan.key,
        evaluation: plan.evaluation,
        claimsFile: config.claimsFile,
      } satisfies RunRecord,
    ],
  });

  const counts = { complete: 0, partial: 0, failed: 0 };
  let next = 0;
  let broken = false;
  const worker = async (): Promise<void> => {
    for (let task = plan.tasks[next++]; task !== undefined; task = plan.tasks[next++]) {
      if (stop?.aborted || broken) {
        return;
      }
      const result = await runTrial(task, config, placeOf(task.variant), plan.evaluation, stop);
      if (result === null) {
        return;
      }
      store.commit({
        contents: result.outputs.map((output) => output.content),
        records: [
          ...result.outputs.map((output) => output.record),
          result.trial,
          ...result.measurements,
        ],
      });
      counts[result.trial.status] += 1;
      onStored(result.trial, task);
    }
  };
  const workers = Math.min(config.concurrency, plan.tasks.length);
  // If one worker throws, the others finish the trial they are on and start no more.
  // The error is reported only after all of them have stopped, so the caller never
  // releases the run lock while a trial is still running.
  const ended = await Promise.allSettled(
    Array.from({ length: workers }, () =>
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
  return { ran: counts.complete + counts.partial + counts.failed, ...counts };
}
