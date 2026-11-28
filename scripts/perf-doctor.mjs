// Perf probe for doctor: `molabel doctor` from its cache, the median of 10 runs. The project
// names one fake route and PATH holds nothing, so the first, fresh doctor asks no model; the
// ten timed runs only read the cache. As a reference it times `molabel --version`, which is
// only startup.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const RUNS = 10;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[RUNS / 2 - 1] + sorted[RUNS / 2]) / 2;
}

function timed(args, cwd, env) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? resolve(Number(process.hrtime.bigint() - started) / 1e6)
        : reject(new Error(`molabel ${args.join(" ")} exited ${code}`)),
    );
  });
}

const root = mkdtempSync(join(tmpdir(), "molabel-perf-doctor-"));
try {
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(join(project, "replies.json"), JSON.stringify({ replies: [{ text: "ready" }] }));
  writeFileSync(
    join(project, "molabel.toml"),
    [
      "[routes.scripted]",
      'type = "fake"',
      'script = "replies.json"',
      "[routes.ollama]",
      'type = "openai-http"',
      'url = "http://127.0.0.1:9/v1"',
    ].join("\n"),
  );
  const env = {
    ...process.env,
    PATH: join(root, "empty"),
    MOLABEL_DOCTOR_CACHE: join(root, "doctor.json"),
  };
  delete env.Path;
  await timed(["doctor", "--fresh"], project, env);
  const doctorRuns = [];
  for (let run = 0; run < RUNS; run += 1) {
    doctorRuns.push(await timed(["doctor"], project, env));
  }
  const versionRuns = [];
  for (let run = 0; run < RUNS; run += 1) {
    versionRuns.push(await timed(["--version"], project, env));
  }
  console.log(
    `molabel doctor from cache: median ${median(doctorRuns).toFixed(0)} ms of ${RUNS} runs`,
  );
  console.log(
    `molabel --version:         median ${median(versionRuns).toFixed(0)} ms of ${RUNS} runs`,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
