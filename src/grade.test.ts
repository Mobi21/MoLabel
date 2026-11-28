import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_OK, runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import type { GradeSummary } from "./grade.ts";
import { gradedTrials, wantedVerdict } from "./grade.ts";
import { withProject } from "./project.test-data.ts";
import { Store } from "./store.ts";

/** The agent writes the case input as its answer, and counts its calls in calls.log. */
const ECHO_AGENT = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
appendFileSync(join(process.argv[2], "calls.log"), "call\\n");
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), readFileSync(process.env.MOLABEL_INPUT));
`;

/**
 * Answers yes when the output equals the key, by writing its answer to MOLABEL_ANSWER_FILE.
 * Some outputs make it misbehave on purpose.
 */
const CHECK_COMMAND = `
import { readFileSync, writeFileSync } from "node:fs";
const output = readFileSync(process.env.MOLABEL_OUTPUT_FILE, "utf8");
const say = (answer) => writeFileSync(process.env.MOLABEL_ANSWER_FILE, answer);
if (output === "crash") process.exit(3);
if (output === "throw") throw new Error("the check script broke");
if (output === "exit-1") { say("no"); process.exit(1); }
if (output === "silent") process.exit(0);
if (output === "maybe") say("maybe\\n");
else if (output === "hang") setInterval(() => {}, 1000);
else if (output === "no-key-given") say(process.env.MOLABEL_KEY_FILE === undefined ? "yes" : "no");
else say(output === readFileSync(process.env.MOLABEL_KEY_FILE, "utf8") ? "yes\\n" : "no");
`;

function configText(checks: string, stages = '["answer"]'): string {
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs", "{project}"])}`,
    'cases = "cases.jsonl"',
    `stages = ${stages}`,
    "concurrency = 2",
    "",
    "[variants.only]",
    "",
    checks,
  ].join("\n");
}

function casesText(cases: readonly { id: string; input: string; key?: string }[]): string {
  return cases.map((entry) => JSON.stringify(entry)).join("\n");
}

async function cli(directory: string, ...args: string[]): Promise<string> {
  const result = await runCli(args, { cwd: directory });
  assert.equal(result.exitCode, EXIT_OK, result.stderr);
  return result.stdout;
}

async function gradeJson(directory: string): Promise<GradeSummary> {
  return JSON.parse(await cli(directory, "grade", "--json"));
}

/** Each check's stored answer for each case, as "yes", "no" or "unknown: <reason>". */
function answers(directory: string): Record<string, Record<string, string>> {
  const config = loadConfig(directory);
  const store = new Store(join(directory, ".molabel"));
  try {
    const found: Record<string, Record<string, string>> = {};
    for (const check of config.checks) {
      const byCase: Record<string, string> = {};
      for (const { trial, case: testCase } of gradedTrials(
        config,
        store.list("trial"),
        new Set(),
      )) {
        const value = store.get("verdict", wantedVerdict(check, trial, testCase).key)?.record.value;
        byCase[testCase.record.id] =
          value === undefined
            ? "missing"
            : value.type === "unknown"
              ? `unknown: ${value.reason}`
              : value.type;
      }
      found[check.name] = byCase;
    }
    return found;
  } finally {
    store.close();
  }
}

function calls(directory: string): number {
  return readFileSync(join(directory, "calls.log"), "utf8").split("\n").length - 1;
}

test("contains and equals compare with the key or a fixed value", async () => {
  const checks = `
[checks.equals-key]
stage = "answer"
type = "equals"
key = true

[checks.contains-key]
stage = "answer"
type = "contains"
key = true

[checks.contains-value]
stage = "answer"
type = "contains"
value = "2"

[checks.equals-value]
stage = "answer"
type = "equals"
value = "x"
`;
  const cases = casesText([
    { id: "a", input: " 42\n", key: "42" },
    { id: "b", input: "420", key: "42" },
    { id: "c", input: "x" },
  ]);
  await withProject(
    { "molabel.toml": configText(checks), "cases.jsonl": cases, "agent.mjs": ECHO_AGENT },
    async (directory) => {
      await cli(directory, "run", "--go");
      await cli(directory, "grade");
      assert.deepEqual(answers(directory), {
        "equals-key": { a: "yes", b: "no", c: "unknown: case c has no key" },
        "contains-key": { a: "yes", b: "yes", c: "unknown: case c has no key" },
        "contains-value": { a: "yes", b: "yes", c: "no" },
        "equals-value": { a: "no", b: "no", c: "yes" },
      });
    },
  );
});

test("a JSON check reads the key first: a bad key is unknown, a bad output is no", async () => {
  const checks = `
[checks.same-as-key]
stage = "answer"
type = "json"
key = true

[checks.has-fields]
stage = "answer"
type = "json"
fields = ["a", "b"]
`;
  const cases = casesText([
    { id: "same", input: '{"a": 1, "b": [2]}', key: '{"b":[2],"a":1}' },
    { id: "other", input: '{"a": 1}', key: '{"a": 2}' },
    { id: "not-json", input: "not json", key: "{}" },
    { id: "bad-key", input: '{"a": 1, "b": 2}', key: "not json" },
    { id: "array", input: '["a", "b"]', key: '["a", "b"]' },
    { id: "both-bad", input: "not json", key: "not json either" },
    { id: "no-key", input: "not json" },
  ]);
  await withProject(
    { "molabel.toml": configText(checks), "cases.jsonl": cases, "agent.mjs": ECHO_AGENT },
    async (directory) => {
      await cli(directory, "run", "--go");
      await cli(directory, "grade");
      assert.deepEqual(answers(directory), {
        "same-as-key": {
          same: "yes",
          other: "no",
          "not-json": "no",
          "bad-key": "unknown: the key of case bad-key is not JSON",
          array: "yes",
          "both-bad": "unknown: the key of case both-bad is not JSON",
          "no-key": "unknown: case no-key has no key",
        },
        "has-fields": {
          same: "yes",
          other: "no",
          "not-json": "no",
          "bad-key": "yes",
          array: "no",
          "both-bad": "no",
          "no-key": "no",
        },
      });
    },
  );
});

test("a command check answers in its answer file, and gives unknown when it cannot", async () => {
  const checks = `
[checks.by-command]
stage = "answer"
type = "command"
command = ${JSON.stringify([process.execPath, "{project}/check.mjs"])}
key = true
timeout = 1

[checks.without-key]
stage = "answer"
type = "command"
command = ${JSON.stringify([process.execPath, "{project}/check.mjs"])}
timeout = 1

[checks.missing-command]
stage = "answer"
type = "command"
command = ["molabel-no-such-command-3f9"]
`;
  const cases = casesText([
    { id: "pass", input: "42", key: "42" },
    { id: "fail", input: "41", key: "42" },
    { id: "crash", input: "crash", key: "42" },
    { id: "throw", input: "throw", key: "42" },
    { id: "exit-1", input: "exit-1", key: "42" },
    { id: "silent", input: "silent", key: "42" },
    { id: "maybe", input: "maybe", key: "42" },
    { id: "hang", input: "hang", key: "42" },
    { id: "no-key-given", input: "no-key-given", key: "42" },
  ]);
  await withProject(
    {
      "molabel.toml": configText(checks),
      "cases.jsonl": cases,
      "agent.mjs": ECHO_AGENT,
      "check.mjs": CHECK_COMMAND,
    },
    async (directory) => {
      await cli(directory, "run", "--go");
      const started = Date.now();
      await cli(directory, "grade");
      // The hung check is ended at its timeout of 1 s, not left running.
      assert.ok(Date.now() - started < 15_000, `grading took ${Date.now() - started} ms`);
      const found = answers(directory);
      const { throw: thrown, ...rest } = found["by-command"] ?? {};
      // Node prints its version last when a script throws, so only the start is fixed.
      assert.match(thrown ?? "", /^unknown: the check command exited with code 1: /);
      assert.deepEqual(rest, {
        pass: "yes",
        fail: "no",
        crash: "unknown: the check command exited with code 3",
        "exit-1": "unknown: the check command exited with code 1",
        silent: "unknown: the check command exited 0 without writing yes or no to its answer file",
        maybe:
          'unknown: the check command wrote "maybe" to its answer file, where yes or no was expected',
        hang: "unknown: the check command timed out after 1 s",
        "no-key-given": "no",
      });
      // Without key = true the command is not given the key.
      assert.equal(found["without-key"]?.["no-key-given"], "yes");
      for (const value of Object.values(found["missing-command"] ?? {})) {
        assert.match(value, /^unknown: the check command could not start molabel-no-such-command/);
      }
    },
  );
});

test("a check on a stage the trial did not write is unknown, not no", async () => {
  const checks = `
[checks.notes]
stage = "notes"
type = "contains"
value = "x"
`;
  await withProject(
    {
      "molabel.toml": configText(checks, '["answer", "notes"]'),
      "cases.jsonl": casesText([{ id: "a", input: "x" }]),
      "agent.mjs": ECHO_AGENT,
    },
    async (directory) => {
      assert.match(await cli(directory, "run", "--go"), /1 partial/);
      await cli(directory, "grade");
      assert.deepEqual(answers(directory), {
        notes: { a: "unknown: the trial wrote no notes stage" },
      });
    },
  );
});

const FIRST_CHECK = `
[checks.first]
stage = "answer"
type = "contains"
value = "1"
`;

const SECOND_CHECK = `
[checks.second]
stage = "answer"
type = "equals"
key = true
`;

const FOUR_CASES = casesText([
  { id: "a", input: "1", key: "1" },
  { id: "b", input: "2", key: "1" },
  { id: "c", input: "13", key: "13" },
  { id: "d", input: "4", key: "4" },
]);

test("adding a check grades only that check and runs no trial", async () => {
  await withProject(
    {
      "molabel.toml": configText(FIRST_CHECK),
      "cases.jsonl": FOUR_CASES,
      "agent.mjs": ECHO_AGENT,
    },
    async (directory) => {
      await cli(directory, "run", "--go");
      const first = await gradeJson(directory);
      assert.deepEqual([first.graded, first.yes, first.no, first.alreadyStored], [4, 2, 2, 0]);
      assert.equal(calls(directory), 4);

      writeFileSync(join(directory, "molabel.toml"), configText(FIRST_CHECK + SECOND_CHECK));
      assert.match(await cli(directory, "run"), /4 done, 0 to run, 0 to retry/);
      const second = await gradeJson(directory);
      assert.deepEqual([second.graded, second.yes, second.no, second.alreadyStored], [4, 3, 1, 4]);
      assert.equal(calls(directory), 4);
      assert.deepEqual(answers(directory).second, { a: "yes", b: "no", c: "yes", d: "yes" });

      const third = await gradeJson(directory);
      assert.deepEqual([third.graded, third.verdicts, third.alreadyStored], [0, 0, 8]);
    },
  );
});

test("rewording a check regrades only that check", async () => {
  await withProject(
    {
      "molabel.toml": configText(FIRST_CHECK + SECOND_CHECK),
      "cases.jsonl": FOUR_CASES,
      "agent.mjs": ECHO_AGENT,
    },
    async (directory) => {
      await cli(directory, "run", "--go");
      assert.equal((await gradeJson(directory)).graded, 8);
      const reworded = FIRST_CHECK.replace('value = "1"', 'value = "3"');
      writeFileSync(join(directory, "molabel.toml"), configText(reworded + SECOND_CHECK));
      const regraded = await gradeJson(directory);
      assert.deepEqual([regraded.graded, regraded.alreadyStored], [4, 4]);
      assert.deepEqual(answers(directory).first, { a: "no", b: "no", c: "yes", d: "no" });
      assert.equal(calls(directory), 4);
    },
  );
});

test("grading reads the measurements stage, and refuses one that is not numbers", async () => {
  const agent = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const input = readFileSync(process.env.MOLABEL_INPUT, "utf8");
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), input);
writeFileSync(join(process.env.MOLABEL_OUTPUT, "usage"), input === "bad" ? "[1]" : JSON.stringify({ cost: input.length }));
`;
  const config = configText("", '["answer", "usage"]').replace(
    'stages = ["answer", "usage"]',
    'stages = ["answer", "usage"]\nmeasurements = "usage"',
  );
  await withProject(
    {
      "molabel.toml": config,
      "cases.jsonl": casesText([
        { id: "a", input: "xx" },
        { id: "b", input: "xxxx" },
        { id: "c", input: "bad" },
      ]),
      "agent.mjs": agent,
    },
    async (directory) => {
      await cli(directory, "run", "--go");
      const graded = await gradeJson(directory);
      assert.equal(graded.measurements, 2);
      assert.deepEqual(graded.problems, [
        "only c trial 1: the usage stage is not a JSON object of numbers",
      ]);
      const report = JSON.parse(await cli(directory, "report", "--json"));
      const cost = report.measurements.find((entry: { name: string }) => entry.name === "cost");
      assert.deepEqual(cost.variants, [{ variant: "only", trials: 2, mean: 3 }]);
      assert.equal((await gradeJson(directory)).measurements, 0);
    },
  );
});

/** Reports cost 1 in the usage stage and cost 2 in the billing stage. */
const TWO_STAGE_AGENT = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "x");
writeFileSync(join(process.env.MOLABEL_OUTPUT, "usage"), JSON.stringify({ cost: 1 }));
writeFileSync(join(process.env.MOLABEL_OUTPUT, "billing"), JSON.stringify({ cost: 2 }));
`;

function measuredFrom(stage: string): string {
  return configText("", '["answer", "usage", "billing"]').replace(
    "concurrency = 2",
    `concurrency = 2\nmeasurements = "${stage}"`,
  );
}

async function costMean(directory: string): Promise<unknown> {
  const report = JSON.parse(await cli(directory, "report", "--json"));
  const cost = report.measurements.find((entry: { name: string }) => entry.name === "cost");
  return cost?.variants.map((row: { mean: number | null; trials: number }) => [
    row.mean,
    row.trials,
  ]);
}

test("switching the measurements stage reports the new stage's numbers", async () => {
  await withProject(
    {
      "molabel.toml": measuredFrom("usage"),
      "cases.jsonl": casesText([{ id: "a", input: "x" }]),
      "agent.mjs": TWO_STAGE_AGENT,
    },
    async (directory) => {
      await cli(directory, "run", "--go");
      assert.equal((await gradeJson(directory)).measurements, 1);
      assert.deepEqual(await costMean(directory), [[1, 1]]);

      writeFileSync(join(directory, "molabel.toml"), measuredFrom("billing"));
      assert.equal((await gradeJson(directory)).measurements, 1);
      assert.deepEqual(await costMean(directory), [[2, 1]]);

      // Switching back needs no new read: the usage stage's numbers are still stored.
      writeFileSync(join(directory, "molabel.toml"), measuredFrom("usage"));
      assert.equal((await gradeJson(directory)).measurements, 0);
      assert.deepEqual(await costMean(directory), [[1, 1]]);
    },
  );
});

test("measurements stored without a stage still load and report", async () => {
  await withProject(
    {
      "molabel.toml": measuredFrom("usage"),
      "cases.jsonl": casesText([{ id: "a", input: "x" }]),
      "agent.mjs": TWO_STAGE_AGENT,
    },
    async (directory) => {
      await cli(directory, "run", "--go");
      // A project measurement as PR3 first stored it: no stage, so its source is not known.
      const store = new Store(join(directory, ".molabel"));
      try {
        const trial = store.list("trial")[0];
        assert.ok(trial !== undefined);
        store.commit({
          records: [{ v: 1, kind: "measurement", trial: trial.key, name: "cost", value: 99 }],
        });
        assert.equal(store.list("measurement").length, 2);
      } finally {
        store.close();
      }
      // molabel's own wall time never had a stage, and still reports.
      const before = JSON.parse(await cli(directory, "report", "--json"));
      assert.deepEqual(
        before.measurements.map((entry: { name: string }) => entry.name),
        ["molabel.wall_s"],
      );
      // Grading reads the stage again and stores the number with its stage.
      assert.equal((await gradeJson(directory)).measurements, 1);
      assert.deepEqual(await costMean(directory), [[1, 1]]);
    },
  );
});
