// Perf probe for the report: `molabel report` over 10,000 verdicts, the median of 10 runs.
// The store holds 1,000 cases, 2 variants and 5 code checks, so 2,000 trials and 10,000
// verdicts. The trials are written straight into the store with the saved plan and a run
// record, and graded once, so the plan is finished and the report decides one claim over
// 1,000 paired slots. The first report stores that final result; the median is of reports
// that only read. As a reference it times `molabel --version`, which is only startup.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../dist/config.js";
import { grade } from "../dist/grade.js";
import { makePlan } from "../dist/plan.js";
import { evaluationHash, hashText, keyOf } from "../dist/records.js";
import { Store } from "../dist/store.js";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
// The number of cases, 1,000 by default: `npm run perf:report -- 2400` gives 24,000 verdicts.
const CASES = Number(process.argv[2] ?? 1000);
const CHECKS = 5;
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
      code === 0
        ? resolve(Number(process.hrtime.bigint() - started) / 1e6)
        : reject(new Error(`molabel ${args.join(" ")} exited ${code}`)),
    );
  });
}

const project = mkdtempSync(join(tmpdir(), "molabel-perf-report-"));
try {
  const checks = Array.from({ length: CHECKS }, (_, index) =>
    [
      `[checks.check${index}]`,
      'stage = "answer"',
      index === 0 ? 'type = "equals"' : 'type = "contains"',
      index === 0 ? "key = true" : `value = "${index}"`,
    ].join("\n"),
  );
  writeFileSync(
    join(project, "molabel.toml"),
    [
      'run = ["node", "agent.mjs"]',
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "",
      "[variants.a]",
      "x = 1",
      "",
      "[variants.b]",
      "x = 2",
      "",
      ...checks,
      "",
      "[claims.a-wins]",
      'text = "a passes check1 more often than b"',
      'measure = "check1"',
      'left = "a"',
      'right = "b"',
    ].join("\n"),
  );
  writeFileSync(
    join(project, "cases.jsonl"),
    Array.from({ length: CASES }, (_, index) =>
      JSON.stringify({ id: `c${index}`, input: `input ${index}`, key: `answer ${index}` }),
    ).join("\n"),
  );

  const config = loadConfig(project);
  const evaluation = evaluationHash(config.evaluation);
  const store = new Store(join(project, ".molabel"));
  const contents = [];
  const plan = makePlan(config, [], { heldOut: false, discarded: new Set() });
  const records = [
    ...config.cases.map((entry) => entry.record),
    plan.record,
    { v: 1, kind: "run", plan: plan.key, evaluation, claimsFile: config.claimsFile },
  ];
  for (const variant of config.variants) {
    records.push(variant.record);
    for (const [index, entry] of config.cases.entries()) {
      const content = `${variant.name} answer ${index}`;
      const output = {
        v: 1,
        kind: "output",
        content: hashText(content),
        parent: null,
        locator: null,
      };
      contents.push(content);
      records.push(output, {
        v: 1,
        kind: "trial",
        variant: variant.key,
        case: entry.key,
        n: 1,
        attempt: 1,
        status: "complete",
        stages: [{ name: "answer", output: keyOf(output) }],
        evaluation,
        reason: null,
      });
    }
  }
  store.commit({ contents, records });
  const graded = await grade(config, project, store);
  const verdicts = store.count("verdict");
  store.close();
  if (graded.graded !== CASES * 2 * CHECKS || verdicts !== CASES * 2 * CHECKS) {
    throw new Error(
      `expected ${CASES * 2 * CHECKS} verdicts, graded ${graded.graded}, stored ${verdicts}`,
    );
  }

  // Stores the final result, so the timed reports below only read.
  await timed(["report"], project);
  const decided = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "report", "--json"], { cwd: project });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.once("error", reject);
    child.once("close", () => resolve(JSON.parse(stdout).claims.list[0].decision));
  });
  if (decided.state !== "decided" || decided.result === "interim" || decided.paired !== CASES) {
    throw new Error(
      `expected a final decision over ${CASES} slots, got ${JSON.stringify(decided)}`,
    );
  }
  const report = [];
  const version = [];
  for (let run = 0; run < RUNS; run += 1) {
    report.push(await timed(["report"], project));
    version.push(await timed(["--version"], project));
  }
  console.log(`store: ${CASES * 2} trials, ${verdicts} verdicts, ${CHECKS} checks`);
  console.log(`molabel report: median ${median(report).toFixed(0)} ms of ${RUNS} runs`);
  console.log(`molabel --version: median ${median(version).toFixed(0)} ms of ${RUNS} runs`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
