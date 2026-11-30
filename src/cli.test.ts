import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXIT_CONFIG,
  EXIT_LOCKED,
  EXIT_OK,
  EXIT_TRIALS_FAILED,
  EXIT_USAGE,
  runCli,
} from "./cli.ts";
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
    assert.match(result.stdout, /2 variants \(careful, sloppy\), 2 cases\n/);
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
    // Trials run at once, so they end in any order. Line i is numbered i, and each trial
    // ends exactly once.
    assert.deepEqual(
      progress.map((line) => line.match(/^\[(\d+)\/4\] /)?.[1]),
      ["1", "2", "3", "4"],
    );
    assert.deepEqual(progress.map((line) => line.replace(/^\[\d+\/4\] /, "")).sort(), [
      "careful c1 trial 1 attempt 1: complete",
      "careful c2 trial 1 attempt 1: complete",
      "sloppy c1 trial 1 attempt 1: complete",
      "sloppy c2 trial 1 attempt 1: complete",
    ]);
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
    assert.deepEqual(json.cases, { included: 2 });
    assert.equal(json.slots, 2);
    assert.deepEqual(json.trials, { total: 4, done: 4, toRun: 0, toRetry: 0, exhausted: 0 });
    assert.equal(json.ran, null);
  });
});

test("--split plans that split alone, and a sealed one needs --unseal", async () => {
  await withProject(project(), async (directory) => {
    const refused = await runCli(["run", "--split", "test", "--json"], { cwd: directory });
    assert.equal(refused.exitCode, EXIT_USAGE);
    const json = JSON.parse(
      (await runCli(["run", "--split", "test", "--unseal", "--json"], { cwd: directory })).stdout,
    );
    assert.deepEqual(json.cases, { included: 1 });
    assert.equal(json.trials.total, 2);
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

test("one run --go at a time per project, and a killed run does not keep the lock", async () => {
  // The first call hangs, so the first molabel stays in its run until it is killed.
  const agent = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
let first = true;
try { mkdirSync(join(process.argv[2], "held")); } catch { first = false; }
if (first) {
  writeFileSync(join(process.argv[2], "held", "pid"), String(process.pid));
  setTimeout(() => {}, 60_000);
} else {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "ok");
}
`;
  const files = {
    "molabel.toml": configText({ run: [process.execPath, "{project}/agent.mjs", "{project}"] }),
    "cases.jsonl": CASES_TEXT,
    "agent.mjs": agent,
  };
  await withProject(files, async (directory) => {
    const bin = fileURLToPath(new URL("./bin.ts", import.meta.url));
    const first = spawn(process.execPath, [bin, "run", "--go"], {
      cwd: directory,
      stdio: "ignore",
    });
    const closed = new Promise((resolve) => first.once("close", resolve));
    const held = join(directory, "held", "pid");
    let agentPid = 0;
    try {
      const until = Date.now() + 15_000;
      while (!existsSync(held) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(existsSync(held), "the first run did not start its agent");

      const second = await runCli(["run", "--go"], { cwd: directory });
      assert.equal(second.exitCode, EXIT_LOCKED);
      assert.equal(second.stdout, "");
      assert.equal(
        second.stderr,
        `molabel: another molabel run --go (process ${first.pid}) is running in this project. Wait for it to end, or stop it, then run again.\n`,
      );
      assert.equal((await runCli(["run"], { cwd: directory })).exitCode, EXIT_OK);

      agentPid = Number(readFileSync(held, "utf8"));
      first.kill("SIGKILL");
      await closed;
      try {
        process.kill(agentPid, "SIGKILL");
      } catch {}

      const third = await runCli(["run", "--go", "--json"], { cwd: directory });
      assert.equal(third.exitCode, EXIT_OK, third.stderr);
      assert.ok(JSON.parse(third.stdout).ran.ran > 0);
      const after = JSON.parse((await runCli(["run", "--json"], { cwd: directory })).stdout);
      assert.equal(after.trials.done, 4);
    } finally {
      first.kill("SIGKILL");
      await closed;
      if (agentPid > 0) {
        try {
          process.kill(agentPid, "SIGKILL");
        } catch {}
      }
    }
  });
});

/** Makes a folder a git repository with everything in it committed. CI's git has no user. */
function commitAll(directory: string): void {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.name", "molabel test");
  git("config", "user.email", "test@molabel.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "start");
}

test("in a git repository, an edit to the project's files makes stored trials stale", async () => {
  await withProject(project(), async (directory) => {
    commitAll(directory);
    assert.equal((await runCli(["run", "--go"], { cwd: directory })).exitCode, EXIT_OK);
    const plan = async () =>
      JSON.parse((await runCli(["run", "--json"], { cwd: directory })).stdout).trials;
    assert.equal((await plan()).done, 4);
    appendFileSync(join(directory, "agent.mjs"), "// an edit\n");
    assert.deepEqual(await plan(), { total: 4, done: 0, toRun: 4, toRetry: 0, exhausted: 0 });
    writeFileSync(join(directory, "agent.mjs"), AGENT);
    assert.equal((await plan()).done, 4, "the same files find the same trials");
    writeFileSync(join(directory, "notes.md"), "an untracked file");
    assert.equal((await plan()).done, 0);
  });
});

test("trials run while the working tree changed are discarded, and never reused", async () => {
  // While the ignored file touch-on exists, every trial writes an untracked file into the
  // project, which changes the working tree under the run.
  const agent = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (existsSync(join(process.argv[2], "touch-on"))) {
  writeFileSync(join(process.argv[2], "touched.txt"), "t");
}
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "ok");
`;
  const files = {
    "molabel.toml": configText({ run: [process.execPath, "{project}/agent.mjs", "{project}"] }),
    "cases.jsonl": CASES_TEXT,
    "agent.mjs": agent,
    ".gitignore": "touch-on\n",
  };
  await withProject(files, async (directory) => {
    commitAll(directory);
    writeFileSync(join(directory, "touch-on"), "");
    const changed = await runCli(["run", "--go"], { cwd: directory });
    assert.equal(changed.exitCode, EXIT_TRIALS_FAILED);
    assert.match(
      changed.stdout,
      /The working tree changed while its trials ran \(tree \w{12} before, \w{12} after\), so the 4 trials it stored in this run are discarded/,
    );
    assert.match(changed.stderr, /trials it stored in this run are discarded/);
    // Back to the tree the discarded trials ran under: they still do not count.
    rmSync(join(directory, "touch-on"));
    rmSync(join(directory, "touched.txt"));
    const progress: string[] = [];
    const again = await runCli(["run", "--go", "--json"], {
      cwd: directory,
      progress: (line) => progress.push(line),
    });
    assert.equal(again.exitCode, EXIT_OK, again.stderr);
    const facts = JSON.parse(again.stdout);
    assert.deepEqual(facts.trials, { total: 4, done: 0, toRun: 4, toRetry: 0, exhausted: 0 });
    assert.equal(facts.ran.ran, 4);
    assert.ok(
      progress.every((line) => line.endsWith("attempt 2: complete")),
      progress.join("\n"),
    );
    const done = JSON.parse((await runCli(["run", "--json"], { cwd: directory })).stdout);
    assert.equal(done.trials.done, 4);
  });
});
