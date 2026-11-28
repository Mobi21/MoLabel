// Perf probe for the runner: tool time per trial with a no-op run command.
// Runs `molabel run --go` on 50 cases with one variant at concurrency 1, 10 times, each on an
// empty store. As a like-for-like reference it starts the same command 50 times in a row
// with no molabel around it. Tool time per trial is the difference of the two medians.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const CASES = 50;
const RUNS = 10;
const NO_OP = [
  process.execPath,
  "-e",
  'require("fs").writeFileSync(process.env.MOLABEL_OUTPUT + "/answer", "x")',
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[RUNS / 2 - 1] + sorted[RUNS / 2]) / 2;
}

function exec(argv, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: "ignore", ...options });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${argv[0]} exited ${code}`)),
    );
  });
}

async function timed(run) {
  const started = process.hrtime.bigint();
  await run();
  return Number(process.hrtime.bigint() - started) / 1e6;
}

const project = mkdtempSync(join(tmpdir(), "molabel-perf-run-"));
try {
  writeFileSync(
    join(project, "molabel.toml"),
    [
      `run = ${JSON.stringify(NO_OP)}`,
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "concurrency = 1",
      "",
      "[variants.only]",
    ].join("\n"),
  );
  writeFileSync(
    join(project, "cases.jsonl"),
    Array.from({ length: CASES }, (_, index) =>
      JSON.stringify({ id: `c${index}`, input: `input ${index}`, key: `key ${index}` }),
    ).join("\n"),
  );

  const molabel = [];
  const bare = [];
  for (let run = 0; run < RUNS; run += 1) {
    rmSync(join(project, ".molabel"), { recursive: true, force: true });
    molabel.push(await timed(() => exec([process.execPath, BIN, "run", "--go"], { cwd: project })));
    const folder = mkdtempSync(join(tmpdir(), "molabel-perf-bare-"));
    mkdirSync(join(folder, "output"));
    const env = { ...process.env, MOLABEL_OUTPUT: join(folder, "output") };
    bare.push(
      await timed(async () => {
        for (let index = 0; index < CASES; index += 1) {
          await exec(NO_OP, { cwd: folder, env });
        }
      }),
    );
    rmSync(folder, { recursive: true, force: true });
  }
  const total = median(molabel) / CASES;
  const command = median(bare) / CASES;
  console.log(`molabel run --go, ${CASES} trials: median ${median(molabel).toFixed(0)} ms`);
  console.log(`the no-op command alone, ${CASES} times: median ${median(bare).toFixed(0)} ms`);
  console.log(
    `per trial: ${total.toFixed(1)} ms in all, ${command.toFixed(1)} ms the command, ${(total - command).toFixed(1)} ms tool time`,
  );
} finally {
  rmSync(project, { recursive: true, force: true });
}
