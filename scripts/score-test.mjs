// Scores and "does not apply", end to end: on a fresh copy of the toy-agent fixture, a command
// check gives each answer a score from 0 to 1, the share of its digits that match the key, and
// writes `na` for every case whose key is 98. Checks that grade stores scores and the na
// answers, that the report leaves those cases out of the comparison and says so, and that
// careful still beats sloppy on the score.
//
//   node scripts/score-test.mjs
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

function fail(message) {
  console.error(`score-test: ${message}`);
  process.exit(1);
}

const CHECK = `import { readFileSync, writeFileSync } from "node:fs";
const output = readFileSync(process.env.MOLABEL_OUTPUT_FILE, "utf8").trim();
const key = readFileSync(process.env.MOLABEL_KEY_FILE, "utf8").trim();
let answer;
if (key === "98") {
  answer = "na";
} else {
  const width = Math.max(output.length, key.length);
  const a = output.padStart(width, " ");
  const b = key.padStart(width, " ");
  let same = 0;
  for (let i = 0; i < width; i += 1) same += a[i] === b[i] ? 1 : 0;
  answer = String(same / width);
}
writeFileSync(process.env.MOLABEL_ANSWER_FILE, answer);
`;

const SCORE = `
[checks.digits]
stage = "answer"
type = "command"
key = true
command = ["node", "{project}/digits.mjs"]

[claims.careful-has-more-right-digits]
text = "Careful answers have more digits right"
measure = "digits"
left = "careful"
right = "sloppy"
`;

const root = mkdtempSync(join(tmpdir(), "molabel-score-test-"));
try {
  const project = join(root, "toy-agent");
  cpSync(FIXTURE, project, { recursive: true });
  appendFileSync(join(project, "molabel.toml"), SCORE);
  writeFileSync(join(project, "digits.mjs"), CHECK);
  const molabel = (...args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

  const ran = molabel("run", "--go");
  if (ran.status !== 0) {
    fail(`run --go exited ${ran.status}: ${ran.stderr}`);
  }
  const cases = readFileSync(join(project, "cases.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.split === undefined);
  const out = cases.filter((entry) => entry.key === "98").length;
  const graded = molabel("grade", "--json");
  const summary = JSON.parse(graded.stdout);
  if (!(summary.scored > 0) || summary.notApplicable !== 2 * out) {
    fail(`expected scores and ${2 * out} checks not applying: ${graded.stdout}`);
  }
  console.log(
    `grade: ${summary.graded} checks, ${summary.scored} scored, ${summary.notApplicable} not applying (the ${out} cases keyed 98, on both variants)`,
  );

  const report = molabel("report", "--json");
  const parsed = JSON.parse(report.stdout);
  const claim = parsed.claims.list.find((entry) => entry.name === "careful-has-more-right-digits");
  const decision = claim.decision;
  if (
    decision.state !== "decided" ||
    decision.expected !== cases.length - out ||
    decision.result !== "better"
  ) {
    fail(
      `expected a better decision over ${cases.length - out} slots: ${JSON.stringify(decision)}`,
    );
  }
  const text = molabel("report").stdout.split("\n");
  const left = text.find((line) => line.includes("Each row counts that variant's own outputs"));
  const headline = text.find((line) => line.includes("careful-has-more-right-digits:"));
  if (left === undefined) {
    fail("the report does not say how many outputs the check does not apply to");
  }
  if (!text[text.indexOf(headline) + 1].includes(`${out} slots left out`)) {
    fail(`the claim does not say it left out ${out} slots`);
  }
  console.log(`report: ${headline.trim()}`);
  console.log(`        ${text[text.indexOf(headline) + 1].trim()}`);
  console.log(`        ${left.trim()}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
