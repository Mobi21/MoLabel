// Judged checks, end to end, on the fake route, with people = "none" and no input: every
// command runs with its input closed, so a prompt for input would end it.
//
//   flow       calibrate passes the judge, then run --go, grade and report reach a final
//              "better" for the variant whose outputs the judge says yes to
//   unknown    with every judge call on the trials scripted to fail, every verdict is unknown,
//              the report says "too many unknown verdicts", and no trial failed
//
//   node scripts/judge-test.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const CASES = 20;

function fail(message) {
  console.error(`judge-test: ${message}`);
  process.exit(1);
}

function reply(answer) {
  return JSON.stringify({ verdicts: [{ item: 1, answer, reason: `scripted ${answer}` }] });
}

// Known-answer items carry KNOWN-YES or KNOWN-NO and are always answered right. With
// `trials`, "GOOD" in a trial's output is yes and "BAD" is no. Anything else gets `otherwise`.
function script(trials, otherwise) {
  const usage = { inputTokens: 120, outputTokens: 9 };
  return JSON.stringify({
    replies: [
      { when: "KNOWN-YES", text: reply("yes"), usage },
      { when: "KNOWN-NO", text: reply("no"), usage },
      ...(trials
        ? [
            { when: "GOOD", text: reply("yes"), usage },
            { when: "BAD", text: reply("no"), usage },
          ]
        : []),
      otherwise,
    ],
  });
}

// The good variant always writes GOOD. The other writes BAD on every second case.
const AGENT = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const careful = JSON.parse(process.env.MOLABEL_SETTINGS).careful;
const n = Number(readFileSync(process.env.MOLABEL_INPUT, "utf8"));
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), careful || n % 2 === 0 ? "GOOD " + n : "BAD " + n);
`;

const KNOWN = [
  ...Array.from({ length: 6 }, (_, index) => ({ output: `KNOWN-YES ${index}`, answer: "yes" })),
  ...Array.from({ length: 6 }, (_, index) => ({ output: `KNOWN-NO ${index}`, answer: "no" })),
];

const CONFIG = `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}
cases = "cases.jsonl"
stages = ["answer"]
people = "none"

[variants.careful]
careful = true

[variants.sloppy]
careful = false

[routes.judge]
type = "fake"
script = "judge.json"

[checks.good]
by = "judge"
stage = "answer"
route = "judge"
question = "Is this answer good?"
known = "known.jsonl"

[claims.careful-helps]
text = "careful answers are better"
measure = "good"
left = "careful"
right = "sloppy"
`;

function project(trials, otherwise) {
  const directory = mkdtempSync(join(tmpdir(), "molabel-judge-test-"));
  writeFileSync(join(directory, "molabel.toml"), CONFIG);
  writeFileSync(join(directory, "agent.mjs"), AGENT);
  writeFileSync(
    join(directory, "known.jsonl"),
    KNOWN.map((item) => JSON.stringify(item)).join("\n"),
  );
  writeFileSync(join(directory, "judge.json"), script(trials, otherwise));
  writeFileSync(
    join(directory, "cases.jsonl"),
    Array.from({ length: CASES }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: String(index),
        family: `f${index}`,
        group: `g${index}`,
      }),
    ).join("\n"),
  );
  return directory;
}

function molabel(directory, ...args) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd: directory,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function expectCode(step, result, code) {
  if (result.code !== code) {
    fail(`${step} exited ${result.code}, expected ${code}:\n${result.out}${result.err}`);
  }
}

const flow = project(true, { error: "no rule" });
try {
  expectCode("calibrate", molabel(flow, "calibrate"), 0);
  expectCode("run --go", molabel(flow, "run", "--go"), 0);
  const graded = molabel(flow, "grade");
  expectCode("grade", graded, 0);
  const report = molabel(flow, "report", "--json");
  expectCode("report", report, 0);
  const claim = JSON.parse(report.out).claims.list[0];
  if (claim.decision.state !== "decided" || claim.decision.result !== "better") {
    fail(`the claim is ${JSON.stringify(claim.decision)}, expected a final better`);
  }
  const text = molabel(flow, "report").out;
  console.log(
    `flow: ${text
      .split("\n")
      .find((line) => line.includes("careful-helps:"))
      .trim()}`,
  );
  console.log(
    `      ${text
      .split("\n")
      .find((line) => line.includes("By a judge"))
      .trim()}`,
  );
} finally {
  rmSync(flow, { recursive: true, force: true });
}

// Known items still answer, so the judge passes; every call about a trial fails.
const broken = project(false, { error: "the judge's model is down" });
try {
  expectCode("calibrate", molabel(broken, "calibrate"), 0);
  const ran = molabel(broken, "run", "--go", "--json");
  expectCode("run --go", ran, 0);
  if (JSON.parse(ran.out).ran?.failed !== 0) {
    fail(`trials failed: ${ran.out}`);
  }
  const graded = molabel(broken, "grade", "--json");
  expectCode("grade", graded, 0);
  const summary = JSON.parse(graded.out);
  if (summary.unknown !== 2 * CASES || summary.yes + summary.no !== 0) {
    fail(`expected ${2 * CASES} unknown verdicts, got ${graded.out}`);
  }
  const report = molabel(broken, "report");
  expectCode("report", report, 0);
  if (!report.out.includes("too many unknown verdicts")) {
    fail(`the report does not say too many unknown verdicts:\n${report.out}`);
  }
  console.log(`unknown: ${summary.unknown} of ${2 * CASES} verdicts unknown, 0 trials failed`);
  console.log(
    `         ${report.out
      .split("\n")
      .find((line) => line.includes("careful-helps:"))
      .trim()}`,
  );
} finally {
  rmSync(broken, { recursive: true, force: true });
}
