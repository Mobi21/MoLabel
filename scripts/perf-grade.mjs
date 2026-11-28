// Perf probe for judges: `molabel grade` over 1,000 judged checks on the fake route, the
// median of 10 runs. The project has 500 cases and 2 variants, so 1,000 trials, and one
// judged check at batch size 1, so 1,000 judge calls. The trials are run and the judge is
// checked once; each timed run grades a fresh copy of that store. As a reference it times
// `molabel --version`, which is only startup.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const CASES = 500;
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

function must(args, cwd) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, stdio: "ignore" });
  if (result.status !== 0) {
    throw new Error(`molabel ${args.join(" ")} exited ${result.status}`);
  }
}

const reply = (answer) => JSON.stringify({ verdicts: [{ item: 1, answer, reason: "scripted" }] });

const root = mkdtempSync(join(tmpdir(), "molabel-perf-grade-"));
try {
  const project = join(root, "project");
  const files = {
    "molabel.toml": `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}
cases = "cases.jsonl"
stages = ["answer"]
concurrency = 16
people = "none"

[variants.a]
side = "a"

[variants.b]
side = "b"

[routes.judge]
type = "fake"
script = "judge.json"

[checks.good]
by = "judge"
stage = "answer"
route = "judge"
question = "Is this answer good?"
known = "known.jsonl"
`,
    "agent.mjs": `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const side = JSON.parse(process.env.MOLABEL_SETTINGS).side;
const input = readFileSync(process.env.MOLABEL_INPUT, "utf8");
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), (Number(input) % 3 === 0 ? "BAD " : "GOOD ") + side + input);
`,
    "cases.jsonl": Array.from({ length: CASES }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: String(index),
        family: `f${index}`,
        group: `g${index % 50}`,
      }),
    ).join("\n"),
    "known.jsonl": [
      ...Array.from({ length: 5 }, (_, i) =>
        JSON.stringify({ output: `GOOD ${i}`, answer: "yes" }),
      ),
      ...Array.from({ length: 5 }, (_, i) => JSON.stringify({ output: `BAD ${i}`, answer: "no" })),
    ].join("\n"),
    "judge.json": JSON.stringify({
      replies: [
        { when: "GOOD", text: reply("yes"), usage: { inputTokens: 100, outputTokens: 5 } },
        { when: "BAD", text: reply("no"), usage: { inputTokens: 100, outputTokens: 5 } },
      ],
    }),
  };
  mkdirSync(project);
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(project, name), text);
  }
  must(["run", "--go"], project);
  must(["calibrate"], project);
  const ready = join(root, "ready-store");
  cpSync(join(project, ".molabel"), ready, { recursive: true });

  const gradeRuns = [];
  for (let run = 0; run < RUNS; run += 1) {
    rmSync(join(project, ".molabel"), { recursive: true, force: true });
    cpSync(ready, join(project, ".molabel"), { recursive: true });
    gradeRuns.push(await timed(["grade"], project));
  }
  const versionRuns = [];
  for (let run = 0; run < RUNS; run += 1) {
    versionRuns.push(await timed(["--version"], project));
  }
  console.log(
    `molabel grade over ${2 * CASES} judged checks: median ${median(gradeRuns).toFixed(0)} ms of ${RUNS} runs`,
  );
  console.log(`molabel --version: median ${median(versionRuns).toFixed(0)} ms of ${RUNS} runs`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
