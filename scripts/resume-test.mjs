// Runs the toy-agent fixture (50 cases, 2 variants), kills molabel after its 37th trial is
// stored, and checks that the same command then runs exactly the other 63, that a third run
// has nothing to do, and that the store holds 100 distinct trials under one unchanged plan.
//
//   node scripts/resume-test.mjs
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../dist/store.js";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));
const KILL_AFTER = 37;
const SIGNAL_WAIT_MS = 120_000;

function molabel(project, args, env = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: project,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const ended = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, ended };
}

async function runToEnd(project, args) {
  const { code, stdout, stderr } = await molabel(project, args).ended;
  if (code !== 0) {
    throw new Error(`molabel ${args.join(" ")} exited ${code}\n${stderr}`);
  }
  return JSON.parse(stdout);
}

/** Starts a run, waits for the agent's signal that KILL_AFTER trials are stored, kills it. */
async function runAndKill(project, signals) {
  const { child, ended } = molabel(project, ["run", "--go", "--json"], {
    TOY_SIGNAL_DIR: signals,
    TOY_HANG_AFTER: String(KILL_AFTER),
  });
  const signalFile = join(signals, "signal");
  const started = Date.now();
  let killRequested = false;
  let agentPid = null;
  const watcher = setInterval(() => {
    if (existsSync(signalFile)) {
      clearInterval(watcher);
      agentPid = Number(readFileSync(signalFile, "utf8"));
      killRequested = child.kill("SIGKILL");
    } else if (Date.now() - started > SIGNAL_WAIT_MS) {
      clearInterval(watcher);
    }
  }, 10);
  const { code, signal, stderr } = await ended;
  clearInterval(watcher);
  if (agentPid !== null) {
    // The hung agent outlives molabel's kill on some systems. End it too.
    try {
      process.kill(agentPid, "SIGKILL");
    } catch {}
  }
  // molabel never finishes by itself here: the agent hangs. Only our kill may end it.
  if (!killRequested || signal !== "SIGKILL") {
    throw new Error(`molabel was not ended by the kill: code ${code}, signal ${signal}\n${stderr}`);
  }
}

function storeFacts(project) {
  const store = new Store(join(project, ".molabel"));
  try {
    const trials = store.list("trial");
    const plans = store.list("plan");
    const cases = new Map(store.list("case").map((entry) => [entry.key, entry.record]));
    const variants = new Map(store.list("variant").map((entry) => [entry.key, entry.record]));
    const outputs = new Map(store.list("output").map((entry) => [entry.key, entry.record]));
    const correct = {};
    for (const { record } of trials) {
      const name = variants.get(record.variant).name;
      const output = outputs.get(record.stages[0]?.output);
      const answer = output && String(store.readContent(output.content));
      const key = String(store.readContent(cases.get(record.case).key));
      correct[name] = (correct[name] ?? 0) + (answer === key ? 1 : 0);
    }
    return {
      trials: trials.length,
      distinctTrialKeys: new Set(trials.map((entry) => entry.key)).size,
      complete: trials.filter((entry) => entry.record.status === "complete").length,
      plans: plans.map((entry) => ({ key: entry.key, body: JSON.stringify(entry.record) })),
      correct,
    };
  } finally {
    store.close();
  }
}

const project = mkdtempSync(join(tmpdir(), "molabel-resume-"));
const signals = mkdtempSync(join(tmpdir(), "molabel-signals-"));
const results = [];
function check(name, ok, detail) {
  results.push(ok);
  console.log(`${ok ? "pass" : "FAIL"}: ${name}: ${detail}`);
}

try {
  cpSync(FIXTURE, project, { recursive: true });

  const planned = await runToEnd(project, ["run", "--json"]);
  check(
    "the plan before any run",
    planned.trials.toRun === 100 && planned.slots === 50 && planned.cases.included === 50,
    `${planned.trials.toRun} to run, ${planned.slots} slots, ${planned.cases.included} cases, ${planned.cases.heldOutLeftOut} held out`,
  );

  await runAndKill(project, signals);
  const afterKill = storeFacts(project);
  check(
    "killed after the 37th trial was stored",
    afterKill.trials === KILL_AFTER && afterKill.plans.length === 1,
    `${afterKill.trials} trials and ${afterKill.plans.length} plan stored, molabel ended by SIGKILL`,
  );
  const savedPlan = afterKill.plans[0];

  const second = await runToEnd(project, ["run", "--go", "--json"]);
  check(
    "the same command runs the rest",
    second.ran.ran === 100 - KILL_AFTER && second.ran.complete === 100 - KILL_AFTER,
    `ran ${second.ran.ran}: ${second.ran.complete} complete, ${second.ran.failed} failed`,
  );

  const third = await runToEnd(project, ["run", "--go", "--json"]);
  check(
    "a third run has nothing to do",
    third.ran.ran === 0 && third.trials.toRun === 0 && third.trials.toRetry === 0,
    `ran ${third.ran.ran}, ${third.trials.done} done, ${third.trials.toRun} to run, ${third.trials.toRetry} to retry`,
  );

  const final = storeFacts(project);
  check(
    "the store holds 100 distinct trials",
    final.trials === 100 && final.distinctTrialKeys === 100 && final.complete === 100,
    `${final.trials} trials, ${final.distinctTrialKeys} distinct keys, ${final.complete} complete`,
  );
  check(
    "the saved plan is unchanged",
    final.plans.length === 1 &&
      final.plans[0].body === savedPlan.body &&
      [planned.plan, second.plan, third.plan].every((key) => key === savedPlan.key),
    `${final.plans.length} plan, key ${savedPlan.key.slice(0, 12)} printed by every run`,
  );
  check(
    "the sloppy variant is worse on the planted cases",
    final.correct.careful === 50 && final.correct.sloppy === 40,
    `careful ${final.correct.careful} of 50 correct, sloppy ${final.correct.sloppy} of 50`,
  );
} finally {
  rmSync(project, { recursive: true, force: true });
  rmSync(signals, { recursive: true, force: true });
}
process.exit(results.every(Boolean) ? 0 : 1);
