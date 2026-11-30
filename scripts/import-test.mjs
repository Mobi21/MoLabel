// Import, end to end: runs and grades a copy of the toy-agent fixture, writes every verdict as
// an import row, imports the file into a second, empty copy, and checks that each claim decides
// the same there, that a second import stores nothing, that a changed row is refused, and that
// run --go reruns no imported trial.
//
//   node scripts/import-test.mjs
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../dist/config.js";
import { gradedTrials, wantedVerdicts } from "../dist/grade.js";
import { discardedTrials } from "../dist/plan.js";
import { Store } from "../dist/store.js";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

function fail(message) {
  console.error(`import-test: ${message}`);
  process.exit(1);
}

function molabel(cwd, ...args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });
}

function rowsOf(directory) {
  const config = loadConfig(directory);
  const store = new Store(join(directory, ".molabel"));
  const rows = [];
  for (const { trial, case: testCase, variant } of gradedTrials(
    config,
    store.list("trial"),
    discardedTrials(store),
  )) {
    for (const check of config.checks) {
      for (const wanted of wantedVerdicts(check, trial, testCase)) {
        const value = store.get("verdict", wanted.key)?.record.value;
        if (value === undefined) {
          fail(`no verdict for ${testCase.record.id}`);
        }
        rows.push({
          source: "toy-run",
          case: testCase.record.id,
          variant,
          repeat: trial.record.n,
          stage: check.stage,
          check: check.name,
          value: value.type === "score" ? value.score : value.type,
        });
      }
    }
  }
  store.close();
  return rows;
}

const claims = (directory) =>
  JSON.parse(molabel(directory, "report", "--json").stdout).claims.list.map((claim) => ({
    name: claim.name,
    decision: claim.decision,
  }));

const jsonLines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n");

const root = mkdtempSync(join(tmpdir(), "molabel-import-test-"));
try {
  const ran = join(root, "ran");
  const imported = join(root, "imported");
  cpSync(FIXTURE, ran, { recursive: true });
  cpSync(FIXTURE, imported, { recursive: true });
  for (const args of [["run", "--go"], ["grade"]]) {
    const result = molabel(ran, ...args);
    if (result.status !== 0) {
      fail(`${args.join(" ")} exited ${result.status}: ${result.stderr}`);
    }
  }
  const rows = rowsOf(ran);
  writeFileSync(join(imported, "rows.jsonl"), jsonLines(rows));
  const first = molabel(imported, "import", "rows.jsonl", "--json");
  if (first.status !== 0) {
    fail(`import exited ${first.status}: ${first.stderr}`);
  }
  if (JSON.stringify(claims(imported)) !== JSON.stringify(claims(ran))) {
    fail("the imported store decides differently from the store that ran");
  }
  const again = JSON.parse(molabel(imported, "import", "rows.jsonl", "--json").stdout);
  if (again.stored.trials !== 0 || again.stored.verdicts !== 0) {
    fail(`a second import stored ${JSON.stringify(again.stored)}`);
  }
  const changed = rows.map((row, index) =>
    index === 0 ? { ...row, value: row.value === "yes" ? "no" : "yes" } : row,
  );
  writeFileSync(join(imported, "changed.jsonl"), jsonLines(changed));
  const refused = molabel(imported, "import", "changed.jsonl");
  if (refused.status === 0 || !/changed\.jsonl:1: disagrees/.test(refused.stderr)) {
    fail(`a changed row was not refused: ${refused.stderr}`);
  }
  const go = JSON.parse(molabel(imported, "run", "--go", "--json").stdout);
  if (go.ran.ran !== 0) {
    fail(`run --go ran ${go.ran.ran} trials of an imported store`);
  }
  if (!/Imported: \d+ trials of careful from toy-run/.test(molabel(imported, "report").stdout)) {
    fail("the report does not say the trials were imported");
  }
  console.log(
    `import-test: ${rows.length} rows imported; every claim decides as in the store that ran`,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
