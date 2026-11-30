// A large import: 220,000 part rows, two cases of 55,000 parts on 2 variants, so one slot
// alone holds more parts than a call's arguments can. Checks that `molabel import` stores every
// row, that a second import stores nothing, and that the report decides from all of them.
//
//   node scripts/import-large-test.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const PARTS = 55_000;

function fail(message) {
  console.error(`import-large-test: ${message}`);
  process.exit(1);
}

function molabel(cwd, ...args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
}

const root = mkdtempSync(join(tmpdir(), "molabel-import-large-"));
try {
  writeFileSync(
    join(root, "molabel.toml"),
    [
      'run = ["node", "agent.mjs"]',
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "[variants.agent]",
      "x = 1",
      "[variants.plain]",
      "x = 2",
      "[checks.points]",
      'stage = "answer"',
      'type = "command"',
      'parts = "points"',
      'command = ["node", "check.mjs"]',
      "[claims.agent-covers-more]",
      'text = "agent covers more"',
      'measure = "points"',
      'left = "agent"',
      'right = "plain"',
    ].join("\n"),
  );
  const ids = Array.from({ length: PARTS }, (_, part) => ({ id: `p${part}` }));
  writeFileSync(
    join(root, "cases.jsonl"),
    ["c0", "c1"].map((id) => JSON.stringify({ id, input: id, parts: { points: ids } })).join("\n"),
  );
  const rows = [];
  for (const id of ["c0", "c1"]) {
    for (const variant of ["agent", "plain"]) {
      for (let part = 0; part < PARTS; part += 1) {
        const yes = variant === "agent" ? part % 4 !== 0 : part % 2 === 0;
        rows.push(
          JSON.stringify({
            source: "lab",
            case: id,
            variant,
            repeat: 1,
            stage: "answer",
            check: "points",
            part: `p${part}`,
            value: yes ? "yes" : "no",
          }),
        );
      }
    }
  }
  writeFileSync(join(root, "rows.jsonl"), rows.join("\n"));
  const first = molabel(root, "import", "rows.jsonl", "--json");
  if (first.status !== 0) {
    fail(`import exited ${first.status}: ${first.stderr}`);
  }
  const stored = JSON.parse(first.stdout).stored;
  if (stored.verdicts !== rows.length || stored.trials !== 4) {
    fail(`stored ${JSON.stringify(stored)}, not 4 trials and ${rows.length} verdicts`);
  }
  const again = JSON.parse(molabel(root, "import", "rows.jsonl", "--json").stdout).stored;
  if (again.verdicts !== 0 || again.trials !== 0) {
    fail(`a second import stored ${JSON.stringify(again)}`);
  }
  const report = molabel(root, "report", "--json");
  const decision = JSON.parse(report.stdout).claims.list[0].decision;
  // agent says yes to 3 parts in 4, plain to 1 in 2: 0.25 on both cases.
  if (Math.abs(decision.interval.estimate - 0.25) > 1e-12 || decision.parts !== 2 * PARTS) {
    fail(`the report decided ${JSON.stringify(decision)}`);
  }
  console.log(`import-large-test: ${rows.length} rows imported and decided`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
