// Perf probe for checks on parts, each the median of 10 runs: `molabel grade` on a command
// check and on the fake judge route, and `molabel report` over the verdicts. The store holds
// 1,000 cases with 24 parts each on 2 variants whose outputs differ: 2,000 outputs and 48,000
// part verdicts. The trials are written straight into the store; each timed grade starts from
// a copy of that ungraded store, and the report reads the graded one. As a reference it times
// `molabel --version`.
//
//   node scripts/perf-parts.mjs [cases]
//   npm run perf:second-judge  (400 cases, two fake judges, a quarter sample)
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../dist/config.js";
import { makePlan } from "../dist/plan.js";
import { evaluationHash, hashText, keyOf } from "../dist/records.js";
import { Store } from "../dist/store.js";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const paired = process.argv[2] === "--paired";
const CASES = Number(paired ? (process.argv[3] ?? 400) : (process.argv[2] ?? 1000));
const PARTS = 24;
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
      code === 0 || code === 3
        ? resolve(Number(process.hrtime.bigint() - started) / 1e6)
        : reject(new Error(`molabel ${args.join(" ")} exited ${code}`)),
    );
  });
}

const reply = JSON.stringify({
  verdicts: Array.from({ length: PARTS }, (_, index) => ({
    item: index + 1,
    answer: "yes",
    reason: "ok",
  })),
});

/** A project with the trials stored and nothing graded, for one kind of check. */
function project(root, kind) {
  const directory = join(root, kind);
  mkdirSync(directory);
  const check =
    kind === "command"
      ? [
          "[checks.points]",
          'stage = "answer"',
          'type = "command"',
          'parts = "points"',
          `command = ${JSON.stringify([process.execPath, "{project}/check.mjs"])}`,
        ]
      : [
          "[routes.judge]",
          'type = "fake"',
          'script = "judge.json"',
          "[checks.points]",
          'by = "judge"',
          'stage = "answer"',
          'route = "judge"',
          'parts = "points"',
          `batch = ${PARTS}`,
          'question = "Does the answer cover the point?"',
          'known = "known.jsonl"',
        ];
  writeFileSync(
    join(directory, "molabel.toml"),
    [
      'run = ["node", "agent.mjs"]',
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "concurrency = 8",
      "[variants.a]",
      "x = 1",
      "[variants.b]",
      "x = 2",
      ...check,
      ...(kind === "paired"
        ? [
            'agrees_with = "second"',
            "sample = 0.25",
            "[routes.second]",
            'type = "fake"',
            'script = "second.json"',
            "[checks.second]",
            'by = "judge"',
            'stage = "answer"',
            'route = "second"',
            'parts = "points"',
            "batch = 1",
            'question = "Is the point covered?"',
            'known = "known.jsonl"',
          ]
        : []),
      "[claims.a-covers-more]",
      'text = "a covers more"',
      'measure = "points"',
      'left = "a"',
      'right = "b"',
    ].join("\n"),
  );
  writeFileSync(
    join(directory, "cases.jsonl"),
    Array.from({ length: CASES }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: `input ${index}`,
        family: `f${index}`,
        group: `g${index % 50}`,
        parts: {
          points: Array.from({ length: PARTS }, (_, part) => ({
            id: `p${part}`,
            text: `point ${part} of ${index}`,
          })),
        },
      }),
    ).join("\n"),
  );
  writeFileSync(
    join(directory, "check.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
const answers = {};
for (const part of JSON.parse(readFileSync(process.env.MOLABEL_PARTS_FILE, "utf8"))) answers[part.id] = "yes";
writeFileSync(process.env.MOLABEL_ANSWER_FILE, JSON.stringify(answers));
`,
  );
  writeFileSync(
    join(directory, "judge.json"),
    JSON.stringify({
      replies: [
        // The ten known items come in one call, five yes and then five no.
        {
          when: "KNOWN-NO",
          text: JSON.stringify({
            verdicts: Array.from({ length: 10 }, (_, index) => ({
              item: index + 1,
              answer: index < 5 ? "yes" : "no",
              reason: "known",
            })),
          }),
        },
        { text: reply },
      ],
    }),
  );
  writeFileSync(
    join(directory, "known.jsonl"),
    [
      ...Array.from({ length: 5 }, (_, i) => ({
        output: `KNOWN-YES ${i}`,
        answer: "yes",
        part: { id: "k", text: "a point" },
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        output: `KNOWN-NO ${i}`,
        answer: "no",
        part: { id: "k", text: "a point" },
      })),
    ]
      .map((item) => JSON.stringify(item))
      .join("\n"),
  );
  if (kind === "paired") {
    const answer = (value) =>
      JSON.stringify({ verdicts: [{ item: 1, answer: value, reason: "ok" }] });
    writeFileSync(
      join(directory, "second.json"),
      JSON.stringify({
        replies: [{ when: "KNOWN-NO", text: answer("no") }, { text: answer("yes") }],
      }),
    );
  }
  const config = loadConfig(directory);
  const evaluation = evaluationHash(config.evaluation);
  const plan = makePlan(config, [], { discarded: new Set() });
  const store = new Store(join(directory, ".molabel"));
  const contents = [];
  const records = [
    ...config.cases.map((entry) => entry.record),
    ...config.variants.map((variant) => variant.record),
    ...config.claims.map((claim) => claim.record),
    plan.record,
    { v: 1, kind: "run", plan: plan.key, evaluation, claimsFile: config.claimsFile },
  ];
  for (const variant of config.variants) {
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
  store.close();
  return directory;
}

const root = mkdtempSync(join(tmpdir(), "molabel-perf-parts-"));
try {
  const results = {};
  for (const kind of paired ? ["paired"] : ["command", "judge"]) {
    const directory = project(root, kind);
    if (kind !== "command") {
      const calibrated = spawnSync(process.execPath, [BIN, "calibrate"], {
        cwd: directory,
        stdio: "ignore",
      });
      if (calibrated.status !== 0) {
        throw new Error(`calibrate exited ${calibrated.status}`);
      }
    }
    const ready = join(root, `${kind}-ready`);
    cpSync(join(directory, ".molabel"), ready, { recursive: true });
    const runs = [];
    for (let run = 0; run < RUNS; run += 1) {
      rmSync(join(directory, ".molabel"), { recursive: true, force: true });
      cpSync(ready, join(directory, ".molabel"), { recursive: true });
      runs.push(await timed(["grade"], directory));
    }
    results[kind] = { directory, grade: median(runs) };
  }
  const directory = paired ? results.paired.directory : results.command.directory;
  const store = new Store(join(directory, ".molabel"));
  const verdicts = store.count("verdict");
  store.close();
  // The first report stores the final result; the timed ones only read.
  await timed(["report"], directory);
  const reports = [];
  const versions = [];
  for (let run = 0; run < RUNS; run += 1) {
    reports.push(await timed(["report"], directory));
    versions.push(await timed(["--version"], directory));
  }
  console.log(
    `store: ${CASES} cases with ${PARTS} parts on 2 variants, ${2 * CASES} outputs, ${verdicts} part verdicts`,
  );
  if (paired) {
    const report = spawnSync(process.execPath, [BIN, "report", "--json"], {
      cwd: directory,
      encoding: "utf8",
    });
    const [pair] = JSON.parse(report.stdout).secondJudges;
    if (
      !pair.compared ||
      pair.compared !== pair.sampled ||
      pair.agreed !== pair.compared ||
      verdicts !== CASES * PARTS * 2 + pair.compared
    ) {
      throw new Error("Expected every sampled part to have two agreeing verdicts");
    }
    console.log(
      `molabel grade, paired fake judges: median ${(results.paired.grade / 1000).toFixed(2)} s of ${RUNS} runs; ${pair.compared} parts compared`,
    );
  } else {
    console.log(
      `molabel grade, command check, one process per output: median ${(results.command.grade / 1000).toFixed(2)} s of ${RUNS} runs`,
    );
    console.log(
      `molabel grade, fake judge, ${PARTS} parts per call: median ${(results.judge.grade / 1000).toFixed(2)} s of ${RUNS} runs`,
    );
  }
  console.log(
    `molabel report over ${verdicts} part verdicts: median ${median(reports).toFixed(0)} ms of ${RUNS} runs`,
  );
  console.log(`molabel --version: median ${median(versions).toFixed(0)} ms of ${RUNS} runs`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
