// Perf probe for case contexts, each the median of 10 runs: `molabel status` and `molabel
// report` on a project of 1,000 cases, each naming its own 100 KB context file, with a judged
// check that shows the context. Neither command needs a context's text, so neither should pay
// for reading 100 MB of them. As a reference it times `molabel --version`.
//
//   node scripts/perf-context.mjs [cases]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const CASES = Number(process.argv[2] ?? 1000);
const SIZE = 100 * 1024;
const RUNS = 10;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[RUNS / 2 - 1] + sorted[RUNS / 2]) / 2;
}

function timed(args, cwd) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const child = spawn(process.execPath, [BIN, ...args], { cwd, stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 || code === 3 || code === 5
        ? resolve(Number(process.hrtime.bigint() - started) / 1e6)
        : reject(new Error(`molabel ${args.join(" ")} exited ${code}`)),
    );
  });
}

const root = mkdtempSync(join(tmpdir(), "molabel-perf-context-"));
try {
  mkdirSync(join(root, "ctx"));
  const filler = "The conversation so far. ".repeat(Math.ceil(SIZE / 25)).slice(0, SIZE);
  const cases = [];
  for (let index = 0; index < CASES; index += 1) {
    writeFileSync(join(root, "ctx", `c${index}.txt`), `case ${index}\n${filler}`);
    cases.push(
      JSON.stringify({ id: `c${index}`, input: `input ${index}`, context: `ctx/c${index}.txt` }),
    );
  }
  writeFileSync(join(root, "cases.jsonl"), cases.join("\n"));
  writeFileSync(
    join(root, "molabel.toml"),
    [
      'run = ["node", "agent.mjs"]',
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "[variants.a]",
      "x = 1",
      "[variants.b]",
      "x = 2",
      "[routes.judge]",
      'type = "fake"',
      'script = "judge.json"',
      "[checks.grounded]",
      'by = "judge"',
      'stage = "answer"',
      'route = "judge"',
      'question = "Is it grounded?"',
      "context = true",
      "[claims.a-grounded]",
      'text = "a is grounded"',
      'measure = "grounded"',
      'left = "a"',
      'right = "b"',
    ].join("\n"),
  );
  const status = [];
  const report = [];
  const versions = [];
  for (let run = 0; run < RUNS; run += 1) {
    status.push(await timed(["status"], root));
    report.push(await timed(["report"], root));
    versions.push(await timed(["--version"], root));
  }
  console.log(`project: ${CASES} cases, each with a ${SIZE / 1024} KB context file`);
  console.log(`molabel status: median ${median(status).toFixed(0)} ms of ${RUNS} runs`);
  console.log(`molabel report: median ${median(report).toFixed(0)} ms of ${RUNS} runs`);
  console.log(`molabel --version: median ${median(versions).toFixed(0)} ms of ${RUNS} runs`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
