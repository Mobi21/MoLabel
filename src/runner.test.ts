import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.ts";
import { makePlan } from "./plan.ts";
import { CASES_TEXT, configText, SECRET_KEY, withProject } from "./project.test-data.ts";
import type { TrialRecord } from "./records.ts";
import { runPlan } from "./runner.ts";
import { Store } from "./store.ts";

/** Runs the plan for a project whose agent is `agent`, and returns the stored trials. */
async function runAgent(
  agent: string,
  options: {
    stages?: string[];
    timeout?: number;
    concurrency?: number;
    before?: (directory: string) => void;
  } = {},
): Promise<{ trials: TrialRecord[]; answers: string[] }> {
  return withProject(
    {
      "molabel.toml": configText({
        run: [process.execPath, "{project}/agent.mjs"],
        ...options,
      }),
      "cases.jsonl": CASES_TEXT,
      "agent.mjs": agent,
    },
    async (directory) => {
      options.before?.(directory);
      const store = new Store(join(directory, ".molabel"));
      try {
        const config = loadConfig(directory);
        await runPlan(
          makePlan(config, [], { heldOut: false, discarded: new Set() }),
          config,
          () => ({ project: directory, failureNote: null }),
          store,
        );
        const trials = store.list("trial").map((entry) => entry.record);
        const answers = store
          .list("output")
          .map((entry) => String(store.readContent(entry.record.content)));
        return { trials, answers };
      } finally {
        store.close();
      }
    },
  );
}

const WRITE_ANSWER = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "ok");
`;

test("the key is absent from everything the run command can see", async () => {
  // The agent reports its arguments, environment, working folder and every file under it.
  const agent = `
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
function walk(folder) {
  return readdirSync(folder).map((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory()
      ? { name, files: walk(path) }
      : { name, text: readFileSync(path, "utf8") };
  });
}
const seen = { argv: process.argv, env: process.env, cwd: process.cwd(), files: walk(process.cwd()) };
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), JSON.stringify(seen));
`;
  let project = "";
  const { trials, answers } = await runAgent(agent, {
    before: (directory) => {
      project = directory;
    },
  });
  assert.equal(trials.length, 4);
  assert.ok(trials.every((trial) => trial.status === "complete"));
  assert.equal(answers.length, 4);
  for (const answer of answers) {
    assert.ok(!answer.includes(SECRET_KEY), "the key leaked to the run command");
    const seen = JSON.parse(answer);
    assert.ok(relative(project, seen.cwd).startsWith(".."), "the command ran inside the project");
    assert.deepEqual(
      seen.files.map((file: { name: string }) => file.name),
      ["input", "output"],
    );
    assert.ok(["1 + 1", "2 + 2"].includes(seen.files[0].text));
    assert.equal(seen.env.MOLABEL_SETTINGS.startsWith('{"carry":'), true);
  }
});

test("each declared stage is stored as an output of its trial", async () => {
  const agent = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "a " + process.env.MOLABEL_CASE);
writeFileSync(join(process.env.MOLABEL_OUTPUT, "notes"), "n " + process.env.MOLABEL_CASE);
`;
  const { trials, answers } = await runAgent(agent, { stages: ["answer", "notes"] });
  assert.deepEqual(
    trials.map((trial) => trial.stages.map((stage) => stage.name)),
    Array(4).fill(["answer", "notes"]),
  );
  assert.deepEqual(answers.sort(), ["a c1", "a c2", "n c1", "n c2"]);
});

test("an undeclared stage fails the trial", async () => {
  const agent = `${WRITE_ANSWER}
writeFileSync(join(process.env.MOLABEL_OUTPUT, "extra"), "x");
`;
  const { trials, answers } = await runAgent(agent);
  assert.ok(trials.every((trial) => trial.status === "failed"));
  assert.equal(trials[0]?.reason, "wrote undeclared stage extra; declared: answer");
  assert.deepEqual(answers, []);
});

test("a missing stage makes the trial partial", async () => {
  const { trials } = await runAgent(WRITE_ANSWER, { stages: ["answer", "notes"] });
  assert.ok(trials.every((trial) => trial.status === "partial"));
  assert.equal(trials[0]?.reason, "did not write stage notes");
  assert.deepEqual(
    trials[0]?.stages.map((stage) => stage.name),
    ["answer"],
  );
});

test("a crash is stored as failed with its exit code and last error line", async () => {
  const { trials } = await runAgent('console.error("warming up\\nboom"); process.exit(3);');
  assert.ok(trials.every((trial) => trial.status === "failed"));
  assert.equal(trials[0]?.reason, "exited with code 3: boom");
});

test("a trial that runs past the timeout is stopped and stored as failed", async () => {
  const started = Date.now();
  const { trials } = await runAgent("setTimeout(() => {}, 60_000);", { timeout: 0.5 });
  assert.ok(Date.now() - started < 20_000);
  assert.ok(trials.every((trial) => trial.status === "failed"));
  assert.equal(trials[0]?.reason, "timed out after 0.5 s");
});

test("a command that cannot start is stored as failed", async () => {
  const { trials } = await withProject(
    {
      "molabel.toml": configText({ run: ["molabel-no-such-command"] }),
      "cases.jsonl": CASES_TEXT,
    },
    async (directory) => {
      const store = new Store(join(directory, ".molabel"));
      try {
        const config = loadConfig(directory);
        await runPlan(
          makePlan(config, [], { heldOut: false, discarded: new Set() }),
          config,
          () => ({ project: directory, failureNote: null }),
          store,
        );
        return { trials: store.list("trial").map((entry) => entry.record) };
      } finally {
        store.close();
      }
    },
  );
  assert.equal(trials.length, 4);
  assert.match(trials[0]?.reason ?? "", /^could not start molabel-no-such-command: .*ENOENT/);
});

test("a retry gets the next attempt number and the failed attempt stays", async () => {
  // Fails until the project holds a file named "fixed".
  const agent = `
import { existsSync } from "node:fs";
if (!existsSync(process.argv[2])) { console.error("not fixed yet"); process.exit(1); }
${WRITE_ANSWER}`;
  const { trials } = await withProject(
    {
      "molabel.toml": configText({
        run: [process.execPath, "{project}/agent.mjs", "{project}/fixed"],
      }),
      "cases.jsonl": CASES_TEXT,
      "agent.mjs": agent,
    },
    async (directory) => {
      const store = new Store(join(directory, ".molabel"));
      try {
        const config = loadConfig(directory);
        const first = makePlan(config, [], { heldOut: false, discarded: new Set() });
        await runPlan(first, config, () => ({ project: directory, failureNote: null }), store);
        writeFileSync(join(directory, "fixed"), "");
        const stored = store.list("trial").map((entry) => entry.record);
        const second = makePlan(config, stored, { heldOut: false, discarded: new Set() });
        assert.deepEqual(second.trials, { total: 4, done: 0, toRun: 0, toRetry: 4, exhausted: 0 });
        assert.equal(second.key, first.key);
        await runPlan(second, config, () => ({ project: directory, failureNote: null }), store);
        assert.equal(store.list("plan").length, 1);
        return { trials: store.list("trial").map((entry) => entry.record) };
      } finally {
        store.close();
      }
    },
  );
  assert.deepEqual(
    trials.map((trial) => [trial.attempt, trial.status]),
    [
      [1, "failed"],
      [1, "failed"],
      [1, "failed"],
      [1, "failed"],
      [2, "complete"],
      [2, "complete"],
      [2, "complete"],
      [2, "complete"],
    ],
  );
  assert.equal(trials[0]?.reason, "exited with code 1: not fixed yet");
});

test("no more trials run at once than the concurrency limit", async () => {
  // Each trial logs when it started and ended, and holds on for a moment in between.
  const agent = `${WRITE_ANSWER}
const start = Date.now();
await new Promise((resolve) => setTimeout(resolve, 300));
writeFileSync(join(process.argv[2], process.env.MOLABEL_CASE + "-" + process.env.MOLABEL_SETTINGS.length), JSON.stringify({ start, end: Date.now() }));
`;
  const spans = await withProject(
    {
      "molabel.toml": configText({
        run: [process.execPath, "{project}/agent.mjs", "{project}/log"],
        concurrency: 2,
      }),
      "cases.jsonl": CASES_TEXT,
      "agent.mjs": agent,
    },
    async (directory) => {
      mkdirSync(join(directory, "log"));
      const store = new Store(join(directory, ".molabel"));
      try {
        const config = loadConfig(directory);
        await runPlan(
          makePlan(config, [], { heldOut: false, discarded: new Set() }),
          config,
          () => ({ project: directory, failureNote: null }),
          store,
        );
      } finally {
        store.close();
      }
      return readdirSync(join(directory, "log")).map(
        (name) =>
          JSON.parse(readFileSync(join(directory, "log", name), "utf8")) as {
            start: number;
            end: number;
          },
      );
    },
  );
  assert.equal(spans.length, 4);
  const most = Math.max(
    ...spans.map(
      (span) => spans.filter((other) => other.start <= span.start && span.start < other.end).length,
    ),
  );
  assert.equal(most, 2);
});

test("an error in one worker is reported only after every running trial has ended", async () => {
  // Each trial takes a moment, so two are running when the first one is stored.
  const agent = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
await new Promise((resolve) => setTimeout(resolve, 300));
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "x");
`;
  await withProject(
    {
      "molabel.toml": configText({
        run: [process.execPath, "{project}/agent.mjs"],
        concurrency: 2,
      }),
      "cases.jsonl": CASES_TEXT,
      "agent.mjs": agent,
    },
    async (directory) => {
      const store = new Store(join(directory, ".molabel"));
      try {
        const config = loadConfig(directory);
        const plan = makePlan(config, [], { heldOut: false, discarded: new Set() });
        let stored = 0;
        const run = runPlan(
          plan,
          config,
          () => ({ project: directory, failureNote: null }),
          store,
          () => {
            stored += 1;
            if (stored === 1) {
              throw new Error("the progress callback broke");
            }
          },
        );
        await assert.rejects(run, /the progress callback broke/);
        const atRejection = store.count("trial");
        // The sibling worker finished the trial it was on, and nothing was started after.
        assert.equal(atRejection, 2);
        assert.ok(atRejection < plan.tasks.length);
        await new Promise((resolve) => setTimeout(resolve, 700));
        assert.equal(store.count("trial"), atRejection, "no trial was still running");
      } finally {
        store.close();
      }
    },
  );
});

// Review 2, H. A ref without the project's folder: its trials fail with the reason and its
// command never starts, whether or not the command names {project}.
test("a place that cannot run fails every trial with its reason and runs nothing", async () => {
  await withProject(
    {
      "molabel.toml": configText({ run: [process.execPath, "{project}/agent.mjs"] }),
      "cases.jsonl": CASES_TEXT,
      "agent.mjs": `import { appendFileSync } from "node:fs";\nappendFileSync(new URL("./ran", import.meta.url), "x");\n${WRITE_ANSWER}`,
    },
    async (directory) => {
      const store = new Store(join(directory, ".molabel"));
      try {
        const config = loadConfig(directory);
        const plan = makePlan(config, [], { heldOut: false, discarded: new Set() });
        const ran = await runPlan(
          plan,
          config,
          () => ({
            project: directory,
            failureNote: "a note",
            cannotRun: "HEAD has no app/ folder",
          }),
          store,
        );
        assert.equal(ran.failed, plan.tasks.length);
        for (const { record } of store.list("trial")) {
          assert.equal(record.status, "failed");
          assert.equal(record.reason, "HEAD has no app/ folder (a note)");
        }
        assert.equal(store.list("output").length, 0);
        assert.ok(!readdirSync(directory).includes("ran"), "the command never started");
      } finally {
        store.close();
      }
    },
  );
});
