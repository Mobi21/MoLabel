// Runs the toy-agent fixture end to end: run --go, grade, report. Checks that the report
// shows 50 of 50 for careful and 40 of 50 for sloppy, that --json carries the same numbers,
// and that grading a second time stores nothing and runs no trial.
//
//   node scripts/report-test.mjs
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RECORD_KINDS } from "../dist/records.js";
import { Store } from "../dist/store.js";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

/** The fixture's claim sloppy-holds-up is a final "worse", so report exits with code 3. */
const EXIT_REGRESSION = 3;

function molabel(project, args, codes = [0]) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: project,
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
    child.once("error", reject);
    child.once("close", (code) =>
      codes.includes(code)
        ? resolve(stdout)
        : reject(new Error(`molabel ${args.join(" ")} exited ${code}\n${stderr}`)),
    );
  });
}

function counts(project) {
  const store = new Store(join(project, ".molabel"));
  try {
    return Object.fromEntries(RECORD_KINDS.map((kind) => [kind, store.count(kind)]));
  } finally {
    store.close();
  }
}

const project = mkdtempSync(join(tmpdir(), "molabel-report-"));
const results = [];
function check(name, ok, detail) {
  results.push(ok);
  console.log(`${ok ? "pass" : "FAIL"}: ${name}: ${detail}`);
}

try {
  cpSync(FIXTURE, project, { recursive: true });

  const ran = JSON.parse(await molabel(project, ["run", "--go", "--json"]));
  check(
    "run --go runs every trial",
    ran.ran.ran === 100 && ran.ran.complete === 100,
    `ran ${ran.ran.ran}: ${ran.ran.complete} complete, ${ran.ran.failed} failed`,
  );

  const graded = JSON.parse(await molabel(project, ["grade", "--json"]));
  check(
    "grade answers the check on every trial",
    graded.graded === 100 && graded.yes === 90 && graded.no === 10 && graded.unknown === 0,
    `${graded.graded} graded: ${graded.yes} yes, ${graded.no} no, ${graded.unknown} unknown, in ${graded.verdicts} verdicts; ${graded.measurements} measurements`,
  );

  const text = await molabel(project, ["report"], [EXIT_REGRESSION]);
  console.log(text.replace(/^/gm, "    "));
  // A row of the check table, not a claim line that also starts with the variant name.
  const row = (variant) =>
    text.split("\n").find((line) => new RegExp(`^ {2}${variant} +\\d`).test(line));
  check(
    "report shows careful 50 of 50 and sloppy 40 of 50",
    /^ {2}careful +50\/50 +100\.0% /.test(row("careful") ?? "") &&
      /^ {2}sloppy +40\/50 +80\.0% /.test(row("sloppy") ?? ""),
    `${row("careful")?.trim()} | ${row("sloppy")?.trim()}`,
  );

  const report = JSON.parse(await molabel(project, ["report", "--json"], [EXIT_REGRESSION]));
  const correct = report.checks.find((entry) => entry.name === "correct");
  const careful = correct.variants.find((entry) => entry.variant === "careful");
  const sloppy = correct.variants.find((entry) => entry.variant === "sloppy");
  const carries = report.measurements.find((entry) => entry.name === "carries");
  const mean = (variant) => carries.variants.find((entry) => entry.variant === variant).mean;
  check(
    "--json carries the same numbers",
    careful.yes === 50 &&
      careful.graded === 50 &&
      careful.passRate === 1 &&
      sloppy.yes === 40 &&
      sloppy.graded === 50 &&
      sloppy.passRate === 0.8 &&
      sloppy.unknownShare === 0,
    `careful ${careful.yes}/${careful.graded} = ${careful.passRate}, sloppy ${sloppy.yes}/${sloppy.graded} = ${sloppy.passRate}`,
  );
  check(
    "the fixture's measurement is reported as a mean per variant",
    mean("careful") === 0.2 && mean("sloppy") === 0,
    `carries: careful ${mean("careful")}, sloppy ${mean("sloppy")}`,
  );

  const before = counts(project);
  const again = JSON.parse(await molabel(project, ["grade", "--json"]));
  const after = counts(project);
  check(
    "grading a second time does nothing",
    again.graded === 0 &&
      again.verdicts === 0 &&
      again.measurements === 0 &&
      again.alreadyStored === 100 &&
      JSON.stringify(after) === JSON.stringify(before),
    `${again.graded} graded, ${again.verdicts} verdicts and ${again.measurements} measurements stored, ${again.alreadyStored} graded already; record counts ${JSON.stringify(after) === JSON.stringify(before) ? "unchanged" : "changed"}, ${after.trial} trials`,
  );
} finally {
  rmSync(project, { recursive: true, force: true });
}
process.exit(results.every(Boolean) ? 0 : 1);
