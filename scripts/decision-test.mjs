// The decision, end to end on the toy-agent fixture and on small projects built from it:
//
//   fixture        sloppy against careful is "worse" and report exits 3; careful against a
//                  copy of itself is "cannot tell"
//   four groups    "cannot tell: too few cases"
//   six groups     a result marked "weak", and exit 0
//   stopped        a run killed halfway is "interim"
//   15% missing    3 of 20 slots whose trials always crash: "cannot tell: incomplete"
//
//   node scripts/decision-test.mjs
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));
const EXIT_REGRESSION = 3;
const KILL_AFTER = 37;
const SIGNAL_WAIT_MS = 120_000;

function start(project, args, env = {}) {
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

/** Runs molabel to its end and fails unless it exits with one of `codes`. */
async function molabel(project, args, codes = [0]) {
  const result = await start(project, args).ended;
  if (!codes.includes(result.code)) {
    throw new Error(`molabel ${args.join(" ")} exited ${result.code}\n${result.stderr}`);
  }
  return result;
}

const results = [];
function check(name, ok, detail) {
  results.push(ok);
  console.log(`${ok ? "pass" : "FAIL"}: ${name}: ${detail}`);
}

/** The first line of a claim in the report text. */
function claimLine(text, name) {
  return (
    text
      .split("\n")
      .find((line) => line.startsWith(`  ${name}: `))
      ?.trim() ?? "(missing)"
  );
}

function claimsBlock(text) {
  const lines = text.split("\n");
  const from = lines.indexOf("Claims");
  const to = lines.findIndex((line, index) => index > from && line === "");
  return lines
    .slice(from, to)
    .map((line) => `    ${line}`)
    .join("\n");
}

/** A copy of the fixture in a fresh folder, with `edit` applied to its molabel.toml. */
function fixtureCopy(edit = (text) => text) {
  const project = mkdtempSync(join(tmpdir(), "molabel-decision-"));
  cpSync(FIXTURE, project, { recursive: true });
  const config = join(project, "molabel.toml");
  writeFileSync(config, edit(readFileSync(config, "utf8")));
  return project;
}

/** An addition whose ones place carries exactly when `carry` is set. */
function addition(index, carry) {
  const a = 10 * (1 + (index % 4)) + (carry ? 7 : 2);
  const b = 10 * (1 + (index % 3)) + (carry ? 5 + (index % 3) : 3 + (index % 4));
  return { input: `${a} + ${b}`, key: String(a + b) };
}

/**
 * A project on the fixture's agent: `groups` groups, the cases in each listed as carry or
 * not, every case its own family. A wrapper ends a case with exit 1 when the variant's
 * `crash` setting lists it, before the agent runs.
 */
function builtProject(groups, options = {}) {
  const project = mkdtempSync(join(tmpdir(), "molabel-decision-"));
  cpSync(join(FIXTURE, "agent.mjs"), join(project, "agent.mjs"));
  writeFileSync(
    join(project, "crash.mjs"),
    [
      "const settings = JSON.parse(process.env.MOLABEL_SETTINGS);",
      "if ((settings.crash ?? []).includes(process.env.MOLABEL_CASE)) process.exit(1);",
      'await import("./agent.mjs");',
      "",
    ].join("\n"),
  );
  const cases = [];
  for (const [index, carries] of groups.entries()) {
    for (const carry of carries) {
      const id = `c${String(cases.length + 1).padStart(2, "0")}`;
      cases.push({ id, group: `g${index + 1}`, ...addition(cases.length, carry) });
    }
  }
  writeFileSync(
    join(project, "cases.jsonl"),
    `${cases.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  const crash = options.crash ?? [];
  writeFileSync(
    join(project, "molabel.toml"),
    [
      'run = ["node", "{project}/crash.mjs"]',
      'cases = "cases.jsonl"',
      'stages = ["answer", "usage"]',
      "concurrency = 4",
      "timeout = 30",
      "",
      "[variants.careful]",
      "carry = true",
      "",
      "[variants.sloppy]",
      "carry = false",
      `crash = ${JSON.stringify(crash)}`,
      "",
      "[checks.correct]",
      'stage = "answer"',
      'type = "equals"',
      "key = true",
      "",
      "[claims.sloppy-holds-up]",
      'text = "Dropping carries does not hurt"',
      'measure = "correct"',
      'left = "sloppy"',
      'right = "careful"',
      "",
    ].join("\n"),
  );
  return project;
}

/** Starts a run, waits for the agent's signal that KILL_AFTER trials are stored, kills it. */
async function runAndKill(project) {
  const signals = mkdtempSync(join(tmpdir(), "molabel-signals-"));
  try {
    const { child, ended } = start(project, ["run", "--go"], {
      TOY_SIGNAL_DIR: signals,
      TOY_HANG_AFTER: String(KILL_AFTER),
    });
    const signalFile = join(signals, "signal");
    const started = Date.now();
    let agentPid = null;
    const watcher = setInterval(() => {
      if (existsSync(signalFile)) {
        clearInterval(watcher);
        agentPid = Number(readFileSync(signalFile, "utf8"));
        child.kill("SIGKILL");
      } else if (Date.now() - started > SIGNAL_WAIT_MS) {
        clearInterval(watcher);
        child.kill("SIGKILL");
      }
    }, 10);
    const { signal } = await ended;
    clearInterval(watcher);
    if (agentPid !== null) {
      try {
        process.kill(agentPid, "SIGKILL");
      } catch {}
    }
    if (agentPid === null || signal !== "SIGKILL") {
      throw new Error(`the run was not stopped after ${KILL_AFTER} trials`);
    }
  } finally {
    rmSync(signals, { recursive: true, force: true });
  }
}

const projects = [];
try {
  // The fixture, with a copy of careful that differs only in a setting the agent ignores.
  const fixture = fixtureCopy(
    (text) =>
      `${text.replace("concurrency = 1", "concurrency = 4")}
[variants.careful-again]
carry = true
copy = 1

[claims.same-as-careful]
text = "A copy of careful does as well as careful"
measure = "correct"
left = "careful-again"
right = "careful"
`,
  );
  projects.push(fixture);
  await molabel(fixture, ["run", "--go"]);
  await molabel(fixture, ["grade"]);
  const report = await molabel(fixture, ["report"], [0, EXIT_REGRESSION]);
  console.log(claimsBlock(report.stdout));
  check(
    "sloppy against careful is worse, and report exits with the regression code",
    /^sloppy-holds-up: worse: sloppy is worse than careful on correct\.$/.test(
      claimLine(report.stdout, "sloppy-holds-up"),
    ) && report.code === EXIT_REGRESSION,
    `exit ${report.code}; ${claimLine(report.stdout, "sloppy-holds-up")}`,
  );
  check(
    "careful against a copy of itself cannot tell",
    /^same-as-careful: cannot tell: the interval includes no difference\.$/.test(
      claimLine(report.stdout, "same-as-careful"),
    ),
    claimLine(report.stdout, "same-as-careful"),
  );
  const json = JSON.parse((await molabel(fixture, ["report", "--json"], [EXIT_REGRESSION])).stdout);
  const decisions = Object.fromEntries(
    json.claims.list.map((claim) => [claim.name, claim.decision]),
  );
  check(
    "--json carries the same decisions, each a first final result",
    decisions["carry-matters"].result === "better" &&
      decisions["sloppy-holds-up"].result === "worse" &&
      decisions["same-as-careful"].result === "cannot tell" &&
      Object.values(decisions).every((decision) => decision.finals === 1),
    Object.entries(decisions)
      .map(([name, decision]) => `${name} ${decision.result}, final ${decision.finals}`)
      .join("; "),
  );

  // Four groups of three cases, one of which carries.
  const four = builtProject(Array(4).fill([true, false, false]));
  projects.push(four);
  await molabel(four, ["run", "--go"]);
  await molabel(four, ["grade"]);
  const fourReport = await molabel(four, ["report"]);
  console.log(claimsBlock(fourReport.stdout));
  check(
    "four groups cannot tell: too few cases, exit 0",
    /^sloppy-holds-up: cannot tell: too few cases\. 4\.0 effective groups, and 5 are needed\.$/.test(
      claimLine(fourReport.stdout, "sloppy-holds-up"),
    ) && fourReport.code === 0,
    `exit ${fourReport.code}; ${claimLine(fourReport.stdout, "sloppy-holds-up")}`,
  );

  // Six groups of three cases with one or two carries each.
  const six = builtProject([
    [true, false, false],
    [true, true, false],
    [true, false, false],
    [true, false, false],
    [true, true, false],
    [true, false, false],
  ]);
  projects.push(six);
  await molabel(six, ["run", "--go"]);
  await molabel(six, ["grade"]);
  const sixReport = await molabel(six, ["report"]);
  console.log(claimsBlock(sixReport.stdout));
  check(
    "six groups give a weak result, which does not use the regression code",
    /^sloppy-holds-up: worse \(weak: 6\.0 effective groups; up to 8 is weak\): /.test(
      claimLine(sixReport.stdout, "sloppy-holds-up"),
    ) && sixReport.code === 0,
    `exit ${sixReport.code}; ${claimLine(sixReport.stdout, "sloppy-holds-up")}`,
  );

  // The fixture stopped after 37 of its 100 trials, then graded.
  const stopped = fixtureCopy();
  projects.push(stopped);
  await runAndKill(stopped);
  await molabel(stopped, ["grade"]);
  const stoppedReport = await molabel(stopped, ["report"]);
  console.log(claimsBlock(stoppedReport.stdout));
  check(
    "a run stopped halfway is interim, exit 0",
    /^sloppy-holds-up: interim, no decision until the plan finishes: 63 trials to run\.$/.test(
      claimLine(stoppedReport.stdout, "sloppy-holds-up"),
    ) && stoppedReport.code === 0,
    `exit ${stoppedReport.code}; ${claimLine(stoppedReport.stdout, "sloppy-holds-up")}`,
  );

  // Ten groups of two cases. Sloppy crashes on 3 of the 20, all three attempts.
  const missing = builtProject(Array(10).fill([true, false]), { crash: ["c01", "c08", "c15"] });
  projects.push(missing);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await molabel(missing, ["run", "--go"], [1]);
  }
  await molabel(missing, ["run", "--go"]);
  await molabel(missing, ["grade"]);
  const missingReport = await molabel(missing, ["report"]);
  console.log(claimsBlock(missingReport.stdout));
  check(
    "15% of slots missing cannot tell: incomplete, exit 0",
    /^sloppy-holds-up: cannot tell: incomplete\. 3 of 20 slots \(15\.0%\) lack a verdict on one variant or both, and at most 10% may\.$/.test(
      claimLine(missingReport.stdout, "sloppy-holds-up"),
    ) && missingReport.code === 0,
    `exit ${missingReport.code}; ${claimLine(missingReport.stdout, "sloppy-holds-up")}`,
  );
} finally {
  for (const project of projects) {
    rmSync(project, { recursive: true, force: true });
  }
}
process.exit(results.length === 7 && results.every(Boolean) ? 0 : 1);
