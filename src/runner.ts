import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, PROJECT_PLACEHOLDER } from "./config.ts";
import type { Plan, Task } from "./plan.ts";
import {
  canonicalJson,
  type Hash,
  hashText,
  keyOf,
  type OutputRecord,
  RECORD_VERSION,
  type TrialRecord,
  type TrialStage,
  type TrialStatus,
} from "./records.ts";
import type { Store } from "./store.ts";

const STDERR_TAIL = 2000;

export interface TrialResult {
  readonly trial: TrialRecord;
  readonly outputs: readonly { readonly record: OutputRecord; readonly content: Buffer }[];
}

export interface RunSummary {
  readonly ran: number;
  readonly complete: number;
  readonly partial: number;
  readonly failed: number;
}

interface Ended {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly startError: Error | null;
  readonly timedOut: boolean;
  readonly stderr: string;
}

/** The environment of the run command: ours, minus any MOLABEL_ variable it inherited. */
function trialEnvironment(task: Task, input: string, output: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.toUpperCase().startsWith("MOLABEL_")) {
      env[name] = value;
    }
  }
  return {
    ...env,
    MOLABEL_INPUT: input,
    MOLABEL_OUTPUT: output,
    MOLABEL_SETTINGS: canonicalJson(task.variant.record.settings),
    MOLABEL_CASE: task.case.record.id,
    MOLABEL_TRIAL: String(task.n),
  };
}

function start(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<Ended> {
  return new Promise((resolve) => {
    const [command, ...args] = argv;
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(command as string, args, {
      cwd,
      env,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const finish = (ended: Omit<Ended, "timedOut" | "stderr">): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ ...ended, timedOut, stderr });
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.once("error", (error) => finish({ code: null, signal: null, startError: error }));
    child.once("close", (code, signal) => finish({ code, signal, startError: null }));
  });
}

function failureReason(ended: Ended, command: string, timeoutMs: number): string | null {
  if (ended.startError !== null) {
    return `could not start ${command}: ${ended.startError.message}`;
  }
  if (ended.timedOut) {
    return `timed out after ${timeoutMs / 1000} s`;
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
 * MOLABEL_OUTPUT. The case key is never written anywhere it can see.
 */
export async function runTrial(
  task: Task,
  config: Config,
  project: string,
  evaluation: Hash,
): Promise<TrialResult> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-trial-"));
  try {
    const input = join(folder, "input");
    const output = join(folder, "output");
    writeFileSync(input, task.case.input);
    mkdirSync(output);
    const argv = config.run.map((part) => part.replaceAll(PROJECT_PLACEHOLDER, project));
    const ended = await start(
      argv,
      folder,
      trialEnvironment(task, input, output),
      config.timeoutMs,
    );

    let status: TrialStatus = "complete";
    let reason = failureReason(ended, argv[0] as string, config.timeoutMs);
    const outputs: { record: OutputRecord; content: Buffer }[] = [];
    const stages: TrialStage[] = [];
    if (reason === null) {
      const written = readdirSync(output, { withFileTypes: true });
      const undeclared = written
        .filter((entry) => !entry.isFile() || !config.stages.includes(entry.name))
        .map((entry) => entry.name)
        .sort();
      if (undeclared.length > 0) {
        reason = `wrote undeclared stage ${undeclared.join(", ")}; declared: ${config.stages.join(", ")}`;
      } else {
        const missing: string[] = [];
        for (const stage of config.stages) {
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
    }
    const trial: TrialRecord = {
      v: RECORD_VERSION,
      kind: "trial",
      variant: task.variant.key,
      case: task.case.key,
      n: task.n,
      attempt: task.attempt,
      status,
      stages: status === "failed" ? [] : stages,
      evaluation,
      reason,
    };
    return { trial, outputs: status === "failed" ? [] : outputs };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Saves the plan with its cases and variants, then runs every task with at most
 * `config.concurrency` at once. Each trial is committed by this process as soon as it ends,
 * before the next task starts in its place.
 */
export async function runPlan(
  plan: Plan,
  config: Config,
  project: string,
  store: Store,
  onStored: (trial: TrialRecord, task: Task) => void = () => {},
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
      plan.record,
    ],
  });

  const counts = { complete: 0, partial: 0, failed: 0 };
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let task = plan.tasks[next++]; task !== undefined; task = plan.tasks[next++]) {
      const result = await runTrial(task, config, project, plan.evaluation);
      store.commit({
        contents: result.outputs.map((output) => output.content),
        records: [...result.outputs.map((output) => output.record), result.trial],
      });
      counts[result.trial.status] += 1;
      onStored(result.trial, task);
    }
  };
  const workers = Math.min(config.concurrency, plan.tasks.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return { ran: counts.complete + counts.partial + counts.failed, ...counts };
}
