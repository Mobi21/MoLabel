// Perf probe for import, each the median of 10 runs: `molabel import` of 48,000 part rows,
// 1,000 cases with 24 parts each on 2 variants, each run into an empty store, and `molabel
// report` over the imported store. As a reference it times `molabel --version`.
//
//   node scripts/perf-import.mjs [cases]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const CASES = Number(process.argv[2] ?? 1000);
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

const root = mkdtempSync(join(tmpdir(), "molabel-perf-import-"));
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
  writeFileSync(
    join(root, "cases.jsonl"),
    Array.from({ length: CASES }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: `input ${index}`,
        family: `f${index % 100}`,
        group: `g${index % 10}`,
        parts: { points: Array.from({ length: PARTS }, (_, part) => ({ id: `p${part}` })) },
      }),
    ).join("\n"),
  );
  const rows = [];
  for (let index = 0; index < CASES; index += 1) {
    for (const variant of ["agent", "plain"]) {
      for (let part = 0; part < PARTS; part += 1) {
        rows.push(
          JSON.stringify({
            source: "lab",
            case: `c${index}`,
            variant,
            repeat: 1,
            stage: "answer",
            check: "points",
            part: `p${part}`,
            value: (index + part + (variant === "agent" ? 0 : 1)) % 3 === 0 ? "no" : "yes",
          }),
        );
      }
    }
  }
  writeFileSync(join(root, "rows.jsonl"), rows.join("\n"));
  const imports = [];
  const versions = [];
  for (let run = 0; run < RUNS; run += 1) {
    rmSync(join(root, ".molabel"), { recursive: true, force: true });
    imports.push(await timed(["import", "rows.jsonl"], root));
    versions.push(await timed(["--version"], root));
  }
  // The first report stores the final result; the timed ones only read.
  await timed(["report"], root);
  const reports = [];
  for (let run = 0; run < RUNS; run += 1) {
    reports.push(await timed(["report"], root));
  }
  console.log(
    `import file: ${CASES} cases with ${PARTS} parts on 2 variants, ${rows.length} part rows`,
  );
  console.log(
    `molabel import into an empty store: median ${(median(imports) / 1000).toFixed(2)} s of ${RUNS} runs`,
  );
  console.log(
    `molabel report over the imported store: median ${median(reports).toFixed(0)} ms of ${RUNS} runs`,
  );
  console.log(`molabel --version: median ${median(versions).toFixed(0)} ms of ${RUNS} runs`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
