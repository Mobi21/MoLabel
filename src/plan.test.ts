import assert from "node:assert/strict";
import { test } from "node:test";
import { type Config, loadConfig } from "./config.ts";
import { finishedTrials, MAX_ATTEMPTS, makePlan } from "./plan.ts";
import { CASES_TEXT, configText, withProject } from "./project.test-data.ts";
import { keyOf, RECORD_VERSION, type TrialRecord, type TrialStatus } from "./records.ts";

function load(
  options: { trials?: number; stages?: string[] } = {},
  split?: string,
): Promise<Config> {
  return withProject(
    {
      "molabel.toml": configText({ run: ["node", "agent.mjs"], ...options }),
      "cases.jsonl": CASES_TEXT,
    },
    (directory) => loadConfig(directory, split),
  );
}

function trial(
  config: Config,
  where: { variant: number; case: number; n: number; attempt: number; status: TrialStatus },
  evaluation?: string,
): TrialRecord {
  const variant = config.variants[where.variant];
  const entry = config.cases[where.case];
  assert.ok(variant && entry);
  return {
    v: RECORD_VERSION,
    kind: "trial",
    variant: variant.key,
    case: entry.key,
    n: where.n,
    attempt: where.attempt,
    status: where.status,
    stages: [],
    evaluation: evaluation ?? makePlan(config, [], { discarded: new Set() }).evaluation,
    reason: where.status === "failed" ? "exited with code 1" : null,
  };
}

test("an empty store plans every trial and lists every expected slot", async () => {
  const config = await load({ trials: 2, stages: ["answer", "notes"] });
  const plan = makePlan(config, [], { discarded: new Set() });
  assert.deepEqual(plan.trials, { total: 8, done: 0, toRun: 8, toRetry: 0, exhausted: 0 });
  assert.equal(plan.cases.length, 2, "the practice split only");
  const [c1, c2] = config.cases;
  assert.ok(c1 && c2);
  assert.deepEqual(
    plan.tasks.map((task) => [task.case.record.id, task.n, task.variant.name, task.attempt]),
    [
      ["c1", 1, "careful", 1],
      ["c1", 1, "sloppy", 1],
      ["c1", 2, "careful", 1],
      ["c1", 2, "sloppy", 1],
      ["c2", 1, "careful", 1],
      ["c2", 1, "sloppy", 1],
      ["c2", 2, "careful", 1],
      ["c2", 2, "sloppy", 1],
    ],
  );
  const slot = (key: string, n: number, stage: string) => ({
    family: "f",
    case: key,
    n,
    stage,
    check: null,
  });
  assert.deepEqual(plan.record.slots, [
    slot(c1.key, 1, "answer"),
    slot(c1.key, 1, "notes"),
    slot(c1.key, 2, "answer"),
    slot(c1.key, 2, "notes"),
    slot(c2.key, 1, "answer"),
    slot(c2.key, 1, "notes"),
    slot(c2.key, 2, "answer"),
    slot(c2.key, 2, "notes"),
  ]);
  assert.deepEqual(
    plan.record.variants,
    config.variants.map((variant) => variant.key),
  );
});

test("stored trials decide what is left: done, retried with the next attempt, or exhausted", async () => {
  const config = await load({ trials: 2 });
  const stored = [
    trial(config, { variant: 0, case: 0, n: 1, attempt: 1, status: "complete" }),
    trial(config, { variant: 1, case: 0, n: 1, attempt: 1, status: "partial" }),
    trial(config, { variant: 0, case: 0, n: 2, attempt: 1, status: "failed" }),
    trial(config, { variant: 0, case: 0, n: 2, attempt: 2, status: "failed" }),
    trial(config, { variant: 1, case: 0, n: 2, attempt: 1, status: "failed" }),
    trial(config, { variant: 1, case: 0, n: 2, attempt: 2, status: "complete" }),
    ...Array.from({ length: MAX_ATTEMPTS }, (_, index) =>
      trial(config, { variant: 0, case: 1, n: 1, attempt: index + 1, status: "failed" }),
    ),
    // Under other evaluation settings, so it does not count.
    trial(config, { variant: 1, case: 1, n: 1, attempt: 1, status: "complete" }, "9".repeat(64)),
  ];
  const plan = makePlan(config, stored, { discarded: new Set() });
  assert.deepEqual(plan.trials, { total: 8, done: 3, toRun: 3, toRetry: 1, exhausted: 1 });
  assert.deepEqual(
    plan.tasks.map((task) => [task.case.record.id, task.n, task.variant.name, task.attempt]),
    [
      ["c1", 2, "careful", 3],
      ["c2", 1, "sloppy", 1],
      ["c2", 2, "careful", 1],
      ["c2", 2, "sloppy", 1],
    ],
  );
});

test("the saved plan does not depend on what is stored", async () => {
  const config = await load();
  const empty = makePlan(config, [], { discarded: new Set() });
  const later = makePlan(
    config,
    [trial(config, { variant: 0, case: 0, n: 1, attempt: 1, status: "complete" })],
    { discarded: new Set() },
  );
  assert.equal(later.key, empty.key);
  assert.deepEqual(later.record, empty.record);
});

test("each split has its own plan, under the same evaluation settings", async () => {
  const practice = makePlan(await load(), [], { discarded: new Set() });
  const testSplit = makePlan(await load({}, "test"), [], { discarded: new Set() });
  assert.equal(testSplit.trials.total, 2);
  assert.deepEqual(
    testSplit.tasks.map((task) => task.case.record.id),
    ["c3", "c3"],
  );
  assert.ok(!practice.tasks.some((task) => task.case.record.id === "c3"));
  assert.notEqual(testSplit.key, practice.key);
  // Every split's cases are in the evaluation settings, so one evaluation hash covers all.
  assert.equal(testSplit.evaluation, practice.evaluation);
});

test("adding a case leaves the trials of the other cases done", async () => {
  const before = await load();
  const stored = makePlan(before, [], { discarded: new Set() }).tasks.map((task) =>
    trial(before, {
      variant: before.variants.findIndex((variant) => variant.key === task.variant.key),
      case: before.cases.findIndex((entry) => entry.key === task.case.key),
      n: task.n,
      attempt: 1,
      status: "complete",
    }),
  );
  const after = await withProject(
    {
      "molabel.toml": configText({ run: ["node", "agent.mjs"] }),
      "cases.jsonl": `${CASES_TEXT.trimEnd()}\n{"id":"added","input":"9+9"}\n`,
    },
    loadConfig,
  );
  const plan = makePlan(after, stored, { discarded: new Set() });
  assert.equal(plan.trials.done, stored.length);
  assert.equal(plan.trials.toRun, after.variants.length);
  assert.ok(plan.tasks.every((task) => task.case.record.id === "added"));
});

const CHECK = ["[checks.correct]", 'stage = "answer"', 'type = "equals"', "key = true"].join("\n");

function loadWith(extra: string, split?: string): Promise<Config> {
  return withProject(
    {
      "molabel.toml": `${configText({ run: ["node", "agent.mjs"], trials: 2, stages: ["answer", "notes"] })}\n${extra}`,
      "cases.jsonl": CASES_TEXT,
    },
    (directory) => loadConfig(directory, split),
  );
}

test("a config with no checks gives its pinned plan", async () => {
  const config = await loadWith("");
  // Pinned. A change here means a saved plan would no longer be found.
  assert.equal(
    makePlan(config, [], { discarded: new Set() }).key,
    "5604d57e67b5bf5d2a718a148eacf7e1b3db2840df9f5c40d88d2f5710da2240",
  );
  assert.equal(
    makePlan(await loadWith("", "test"), [], { discarded: new Set() }).key,
    "5541aaa2d8f699e492b67425e48db4671f7046eaf7eb23acbd775bf89a966bb0",
  );
});

test("with checks, each slot carries its check, and the trials stay the same", async () => {
  const before = await loadWith("");
  const config = await loadWith(CHECK);
  const [check] = config.checks;
  assert.ok(check);
  const plan = makePlan(config, [], { discarded: new Set() });
  // One slot per case, repeat and check, on the check's stage. The notes stage has no check.
  assert.deepEqual(
    plan.record.slots.map((slot) => [slot.n, slot.stage, slot.check]),
    [
      [1, "answer", check.key],
      [2, "answer", check.key],
      [1, "answer", check.key],
      [2, "answer", check.key],
    ],
  );
  assert.deepEqual(plan.record.evaluation.checks, [check.key]);
  const old = makePlan(before, [], { discarded: new Set() });
  assert.notEqual(plan.key, old.key);
  assert.equal(plan.evaluation, old.evaluation);
  // A trial stored under the plan without checks counts for the plan with them.
  const stored = trial(before, { variant: 0, case: 0, n: 1, attempt: 1, status: "complete" });
  assert.equal(makePlan(config, [stored], { discarded: new Set() }).trials.done, 1);
});

test("a discarded trial does not count: its slot runs again under the next attempt number", async () => {
  const config = await load();
  const complete = trial(config, { variant: 0, case: 0, n: 1, attempt: 1, status: "complete" });
  const failures = Array.from({ length: MAX_ATTEMPTS - 1 }, (_, index) =>
    trial(config, { variant: 1, case: 0, n: 1, attempt: index + 1, status: "failed" }),
  );
  const discardedFailure = trial(config, {
    variant: 1,
    case: 0,
    n: 1,
    attempt: MAX_ATTEMPTS,
    status: "complete",
  });
  const stored = [complete, ...failures, discardedFailure];
  const discarded = new Set([keyOf(complete), keyOf(discardedFailure)]);
  const plan = makePlan(config, stored, { discarded });
  // The discarded complete trial leaves its slot to run; the other slot has two failures,
  // and its discarded third attempt is neither done nor a failure, so attempts remain.
  assert.deepEqual(plan.trials, { total: 4, done: 0, toRun: 3, toRetry: 1, exhausted: 0 });
  assert.deepEqual(
    plan.tasks
      .filter((task) => task.case.record.id === "c1")
      .map((task) => [task.variant.name, task.attempt]),
    [
      ["careful", 2],
      ["sloppy", MAX_ATTEMPTS + 1],
    ],
  );
  const entries = stored.map((record) => ({ key: keyOf(record), record }));
  assert.equal(finishedTrials(entries, plan.evaluation, discarded).size, 0);
  assert.equal(finishedTrials(entries, plan.evaluation, new Set()).size, 2);
});
