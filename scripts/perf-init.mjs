// Perf probe for init: `molabel init` on a copy of a real repository, the median of 10 runs.
// The repository is copied into a temporary folder once, without node_modules, and the files
// init writes are removed after each run. As a reference it times `molabel --version`.
//
//   node scripts/perf-init.mjs [repository]
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const source = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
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
      code === 0
        ? resolve(Number(process.hrtime.bigint() - started) / 1e6)
        : reject(new Error(`molabel ${args.join(" ")} exited ${code}`)),
    );
  });
}

function countFiles(folder) {
  let count = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    count += entry.isDirectory() ? countFiles(path) : 1;
  }
  return count;
}

const root = mkdtempSync(join(tmpdir(), "molabel-perf-init-"));
try {
  const project = join(root, basename(source));
  cpSync(source, project, {
    recursive: true,
    filter: (path) => !["node_modules", ".molabel", "molabel.toml"].includes(basename(path)),
  });
  const files = countFiles(project);
  const runs = [];
  for (let run = 0; run < RUNS; run += 1) {
    runs.push(await timed(["init"], project));
    rmSync(join(project, "molabel.toml"));
    try {
      if (statSync(join(project, "cases.jsonl")).isFile()) {
        rmSync(join(project, "cases.jsonl"));
      }
    } catch {}
  }
  const version = [];
  for (let run = 0; run < RUNS; run += 1) {
    version.push(await timed(["--version"], project));
  }
  console.log(`repository: ${basename(source)}, ${files} files with .git, without node_modules`);
  console.log(`molabel init: median ${median(runs).toFixed(0)} ms of ${RUNS} runs`);
  console.log(`molabel --version: median ${median(version).toFixed(0)} ms of ${RUNS} runs`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
