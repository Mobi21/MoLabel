// Checks on parts, end to end: on a fresh copy of the toy-agent fixture, each case gets a parts
// list "digits", one part per digit of its key, and a command check answers every digit of an
// answer in one run, by part id. The first case has no digits list, so the check does not
// apply to it. Checks that grade runs one process per output, stores one verdict per part,
// that the report counts parts and pairs them, and that careful beats sloppy on digits.
//
//   node scripts/parts-test.mjs
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

function fail(message) {
  console.error(`parts-test: ${message}`);
  process.exit(1);
}

const CHECK = `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.argv[2], "ran-" + process.pid), "");
const output = readFileSync(process.env.MOLABEL_OUTPUT_FILE, "utf8").trim();
const answers = {};
for (const part of JSON.parse(readFileSync(process.env.MOLABEL_PARTS_FILE, "utf8"))) {
  // A digit counts from the right, so a missing digit is a wrong one.
  answers[part.id] = output[output.length - 1 - part.place] === part.digit ? "yes" : "no";
}
writeFileSync(process.env.MOLABEL_ANSWER_FILE, JSON.stringify(answers));
`;

const PARTS_CHECK = `
[checks.digits-right]
stage = "answer"
type = "command"
key = true
parts = "digits"
command = ["node", "{project}/digits.mjs", "{project}/runs"]

[claims.careful-gets-digits]
text = "Careful gets more digits right"
measure = "digits-right"
left = "careful"
right = "sloppy"
`;

const root = mkdtempSync(join(tmpdir(), "molabel-parts-test-"));
try {
  const project = join(root, "toy-agent");
  cpSync(FIXTURE, project, { recursive: true });
  appendFileSync(join(project, "molabel.toml"), PARTS_CHECK);
  writeFileSync(join(project, "digits.mjs"), CHECK);
  mkdirSync(join(project, "runs"));
  const lines = readFileSync(join(project, "cases.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const cases = lines.map((line, index) => {
    const entry = JSON.parse(line);
    if (index === 0) {
      return entry;
    }
    const digits = [...entry.key]
      .reverse()
      .map((digit, place) => ({ id: `d${place}`, place, digit }));
    return { ...entry, parts: { digits } };
  });
  writeFileSync(
    join(project, "cases.jsonl"),
    cases.map((entry) => JSON.stringify(entry)).join("\n"),
  );
  const inRun = cases.filter((entry) => entry.split === undefined);
  const withParts = inRun.filter((entry) => entry.parts !== undefined);
  const partCount = withParts.reduce((sum, entry) => sum + entry.parts.digits.length, 0);
  const molabel = (...args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

  molabel("run", "--go");
  const status = JSON.parse(molabel("status", "--json").stdout);
  const toGrade = status.blockers.find((blocker) => blocker.kind === "to-grade");
  if (toGrade === undefined || !toGrade.message.includes("parts to grade")) {
    fail(`status does not count the parts to grade: ${JSON.stringify(status.blockers)}`);
  }
  console.log(`status: ${toGrade.message}`);
  const graded = JSON.parse(molabel("grade", "--json").stdout);
  const runs = readdirSync(join(project, "runs")).filter((name) => name.startsWith("ran-")).length;
  if (runs > 2 * withParts.length || runs === 0) {
    fail(`expected at most one check process per output, got ${runs}`);
  }
  console.log(
    `grade: ${graded.verdicts} new verdicts for ${2 * partCount} part checks, from ${runs} check processes`,
  );
  const report = JSON.parse(molabel("report", "--json").stdout);
  const claim = report.claims.list.find((entry) => entry.name === "careful-gets-digits");
  const decision = claim.decision;
  if (
    decision.state !== "decided" ||
    decision.result !== "better" ||
    decision.parts !== partCount ||
    decision.leftOut !== 1
  ) {
    fail(
      `expected careful better over ${partCount} parts with one slot left out: ${JSON.stringify(decision)}`,
    );
  }
  const text = molabel("report").stdout.split("\n");
  const headline = text.find((line) => line.includes("careful-gets-digits:"));
  console.log(`report: ${headline.trim()}`);
  console.log(`        ${text[text.indexOf(headline) + 1].trim()}`);
  console.log(`        ${text.find((line) => line.includes("by part of digits")).trim()}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
