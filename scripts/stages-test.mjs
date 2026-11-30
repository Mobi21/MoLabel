// Uneven cases, end to end: on a fresh copy of the toy-agent fixture, every second case lists
// only the answer stage, so the agent writes no usage stage for it. A json check on the usage
// stage does not apply to those cases. Checks that every trial is complete, that the usage
// check is left out for the cases without it, that their measurements are simply absent, and
// that both claims reach a final decision rather than "incomplete".
//
//   node scripts/stages-test.mjs
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

function fail(message) {
  console.error(`stages-test: ${message}`);
  process.exit(1);
}

const USAGE_CHECK = `
[checks.reports-carries]
stage = "usage"
type = "json"
fields = ["carries"]
`;

const root = mkdtempSync(join(tmpdir(), "molabel-stages-test-"));
try {
  const project = join(root, "toy-agent");
  cpSync(FIXTURE, project, { recursive: true });
  appendFileSync(join(project, "molabel.toml"), USAGE_CHECK);
  const lines = readFileSync(join(project, "cases.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const cases = lines.map((line, index) => {
    const entry = JSON.parse(line);
    return index % 2 === 1 ? { ...entry, stages: ["answer"] } : entry;
  });
  writeFileSync(
    join(project, "cases.jsonl"),
    cases.map((entry) => JSON.stringify(entry)).join("\n"),
  );
  const inRun = cases.filter((entry) => entry.split === undefined);
  const short = inRun.filter((entry) => entry.stages !== undefined).length;
  const molabel = (...args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

  const ran = JSON.parse(molabel("run", "--go", "--json").stdout);
  if (ran.ran.complete !== 2 * inRun.length || ran.ran.partial !== 0 || ran.ran.failed !== 0) {
    fail(`expected ${2 * inRun.length} complete trials: ${JSON.stringify(ran.ran)}`);
  }
  console.log(
    `run: ${ran.ran.complete} complete trials; ${short} of ${inRun.length} cases have only the answer stage`,
  );
  const graded = JSON.parse(molabel("grade", "--json").stdout);
  if (graded.notApplicable !== 2 * short) {
    fail(`expected ${2 * short} checks not applying: ${JSON.stringify(graded)}`);
  }
  console.log(
    `grade: ${graded.graded} checks, ${graded.notApplicable} not applying; ${graded.measurements} measurements`,
  );
  const report = JSON.parse(molabel("report", "--json").stdout);
  for (const claim of report.claims.list) {
    if (
      claim.decision.state !== "decided" ||
      claim.decision.result === "interim" ||
      claim.decision.reason === "incomplete"
    ) {
      fail(`claim ${claim.name} is not final: ${JSON.stringify(claim.decision)}`);
    }
  }
  const usage = report.measurements.find((entry) => entry.name === "carries");
  if (usage === undefined || usage.variants.some((row) => row.trials !== inRun.length - short)) {
    fail(
      `carries should be measured on ${inRun.length - short} trials per variant: ${JSON.stringify(usage)}`,
    );
  }
  const text = molabel("report").stdout.split("\n");
  for (const claim of report.claims.list) {
    console.log(`report: ${text.find((line) => line.includes(`${claim.name}:`)).trim()}`);
  }
  console.log(`        carries measured on ${usage.variants[0].trials} trials per variant`);
  const status = JSON.parse(molabel("status", "--json").stdout);
  if (!status.final) {
    fail(`status is not final: ${JSON.stringify(status.blockers)}`);
  }
  console.log("status: nothing blocks a decision");
} finally {
  rmSync(root, { recursive: true, force: true });
}
