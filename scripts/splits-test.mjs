// Splits, end to end, on a copy of the toy-agent fixture, whose four "h" cases are in the sealed
// test split: run and grade work on practice alone; the test split is refused without
// --unseal and recorded each time it is opened; status counts the openings and never gives a
// command that opens it; and export leaves the test split's cases out.
//
//   node scripts/splits-test.mjs
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

function fail(message) {
  console.error(`splits-test: ${message}`);
  process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), "molabel-splits-test-"));
try {
  const project = join(root, "toy-agent");
  cpSync(FIXTURE, project, { recursive: true });
  const molabel = (...args) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: project, encoding: "utf8" });

  const practice = JSON.parse(molabel("run", "--go", "--json").stdout);
  if (practice.cases.included !== 50 || practice.ran.ran !== 100) {
    fail(`practice ran ${JSON.stringify({ cases: practice.cases, ran: practice.ran })}`);
  }
  molabel("grade");
  const refused = molabel("run", "--split", "test");
  if (refused.status === 0 || !/split test is sealed/.test(refused.stderr)) {
    fail(`the sealed split opened without --unseal: ${refused.stderr}`);
  }
  const opened = molabel("run", "--go", "--split", "test", "--unseal", "--json");
  if (opened.status !== 0 || JSON.parse(opened.stdout).ran.ran !== 8) {
    fail(`run --split test --unseal: ${opened.stderr}`);
  }
  const status = molabel("status").stdout;
  if (
    !/sealed split test was opened 1 time/i.test(status) ||
    /--unseal|--split test/.test(status)
  ) {
    fail(`status: ${status}`);
  }
  const report = JSON.parse(molabel("report", "--json").stdout);
  if (report.cases.included !== 50 || report.sealed?.[0]?.opened !== 1) {
    fail(`report: ${JSON.stringify({ cases: report.cases, sealed: report.sealed })}`);
  }
  const exported = molabel("export")
    .stdout.trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const testCases = exported.filter((line) => line.kind === "case" && line.record.split === "test");
  const trials = exported.filter((line) => line.kind === "trial").length;
  if (testCases.length !== 0 || trials !== 100) {
    fail(`export held ${testCases.length} test cases and ${trials} trials`);
  }
  console.log(
    "splits-test: practice ran alone, the sealed split opened only with --unseal and was counted, and export kept to practice",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
