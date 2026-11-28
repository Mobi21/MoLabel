import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_CONFIG, EXIT_OK, EXIT_TRIALS_FAILED, EXIT_USAGE, runCli } from "./cli.ts";
import { CASES_TEXT, configText, withProject } from "./project.test-data.ts";

const OPTIONS = { cwd: process.cwd() };

const AGENT = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.env.MOLABEL_CASE === process.argv[2]) process.exit(2);
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "ok");
`;

/** A project whose agent fails on the case named by `failOn`. */
function project(failOn = "none"): Record<string, string> {
  return {
    "molabel.toml": configText({ run: [process.execPath, "{project}/agent.mjs", failOn] }),
    "cases.jsonl": CASES_TEXT,
    "agent.mjs": AGENT,
  };
}

test("--version prints the package version", async () => {
  const result = await runCli(["--version"], OPTIONS);
  assert.equal(result.exitCode, EXIT_OK);
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(result.stdout, `${manifest.version}\n`);
  assert.equal(result.stderr, "");
});

test("an unknown argument is a usage error", async () => {
  const result = await runCli(["--nope"], OPTIONS);
  assert.equal(result.exitCode, EXIT_USAGE);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unknown argument --nope/);
  assert.match((await runCli(["run", "--gogo"], OPTIONS)).stderr, /unknown argument --gogo/);
});

test("run prints the plan and runs nothing", async () => {
  await withProject(project(), async (directory) => {
    const result = await runCli(["run"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_OK);
    assert.match(result.stdout, /2 variants \(careful, sloppy\), 2 cases \(1 held out, left out\)/);
    assert.match(result.stdout, /Expected slots: 2 \(family, case, trial, stage\)/);
    assert.match(result.stdout, /Trials: 4 in all, 0 done, 4 to run, 0 to retry/);
    assert.match(result.stdout, /Nothing was run\. Add --go to run 4 trials\./);
    assert.equal(existsSync(join(directory, ".molabel")), false);
  });
});

test("run --go runs the plan, and running it again finds nothing to do", async () => {
  await withProject(project(), async (directory) => {
    const progress: string[] = [];
    const first = await runCli(["run", "--go"], {
      cwd: directory,
      progress: (line) => progress.push(line),
    });
    assert.equal(first.exitCode, EXIT_OK);
    assert.match(first.stdout, /Ran 4 trials: 4 complete, 0 partial, 0 failed/);
    assert.equal(progress.length, 4);
    assert.match(progress[0] ?? "", /^\[1\/4\] careful c1 trial 1 attempt 1: complete$/);
    const again = await runCli(["run", "--go"], { cwd: directory });
    assert.match(again.stdout, /Trials: 4 in all, 4 done, 0 to run/);
    assert.match(again.stdout, /Nothing to run\./);
  });
});

test("--json prints the same facts", async () => {
  await withProject(project(), async (directory) => {
    const text = await runCli(["run", "--go"], { cwd: directory });
    const json = JSON.parse((await runCli(["run", "--json"], { cwd: directory })).stdout);
    assert.match(text.stdout, new RegExp(`^Plan ${json.plan.slice(0, 12)}:`));
    assert.match(text.stdout, new RegExp(`Evaluation settings ${json.evaluation.slice(0, 12)}`));
    assert.deepEqual(
      json.variants.map((variant: { name: string }) => variant.name),
      ["careful", "sloppy"],
    );
    assert.deepEqual(json.cases, { included: 2, heldOutLeftOut: 1 });
    assert.equal(json.slots, 2);
    assert.deepEqual(json.trials, { total: 4, done: 4, toRun: 0, toRetry: 0, exhausted: 0 });
    assert.equal(json.ran, null);
  });
});

test("--held-out adds the held-out cases to the plan", async () => {
  await withProject(project(), async (directory) => {
    const json = JSON.parse(
      (await runCli(["run", "--held-out", "--json"], { cwd: directory })).stdout,
    );
    assert.deepEqual(json.cases, { included: 3, heldOutLeftOut: 0 });
    assert.equal(json.trials.total, 6);
  });
});

test("failed trials make the exit code non-zero and are retried by the same command", async () => {
  await withProject(project("c2"), async (directory) => {
    const result = await runCli(["run", "--go", "--json"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_TRIALS_FAILED);
    assert.deepEqual(JSON.parse(result.stdout).ran, { ran: 4, complete: 2, partial: 0, failed: 2 });
    const retry = await runCli(["run", "--go", "--json"], { cwd: directory });
    assert.equal(JSON.parse(retry.stdout).trials.toRetry, 2);
  });
});

test("a config error exits with the file and line", async () => {
  const files = project();
  files["molabel.toml"] = `retries = 2\n${files["molabel.toml"]}`;
  await withProject(files, async (directory) => {
    const result = await runCli(["run"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_CONFIG);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "molabel: molabel.toml:1: unknown setting retries\n");
  });
});
