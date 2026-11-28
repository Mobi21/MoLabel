import assert from "node:assert/strict";
import { test } from "node:test";
import { type Config, loadConfig } from "./config.ts";
import { finishedTrials, MAX_ATTEMPTS, makePlan } from "./plan.ts";
import { CASES_TEXT, configText, withProject } from "./project.test-data.ts";
import { keyOf, RECORD_VERSION, type TrialRecord, type TrialStatus } from "./records.ts";

function load(options: { trials?: number; stages?: string[] } = {}): Promise<Config> {
  return withProject(
    {
      "molabel.toml": configText({ run: ["node", "agent.mjs"], ...options }),
      "cases.jsonl": CASES_TEXT,
    },
    loadConfig,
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
    evaluation:
      evaluation ?? makePlan(config, [], { heldOut: false, discarded: new Set() }).evaluation,
    reason: where.status === "failed" ? "exited with code 1" : null,
  };
}

test("an empty store plans every trial and lists every expected slot", async () => {
  const config = await load({ trials: 2, stages: ["answer", "notes"] });
  const plan = makePlan(config, [], { heldOut: false, discarded: new Set() });
  assert.deepEqual(plan.trials, { total: 8, done: 0, toRun: 8, toRetry: 0, exhausted: 0 });
  assert.equal(plan.heldOutLeftOut, 1);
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
  const plan = makePlan(config, stored, { heldOut: false, discarded: new Set() });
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
  const empty = makePlan(config, [], { heldOut: false, discarded: new Set() });
  const later = makePlan(
    config,
    [trial(config, { variant: 0, case: 0, n: 1, attempt: 1, status: "complete" })],
    { heldOut: false, discarded: new Set() },
  );
  assert.equal(later.key, empty.key);
  assert.deepEqual(later.record, empty.record);
});

test("held-out cases are planned only when asked for", async () => {
  const config = await load();
  const without = makePlan(config, [], { heldOut: false, discarded: new Set() });
  const withHeldOut = makePlan(config, [], { heldOut: true, discarded: new Set() });
  assert.equal(withHeldOut.heldOutLeftOut, 0);
  assert.equal(withHeldOut.trials.total, 6);
  assert.ok(withHeldOut.tasks.some((task) => task.case.record.id === "c3"));
  assert.ok(!without.tasks.some((task) => task.case.record.id === "c3"));
  assert.notEqual(withHeldOut.key, without.key);
  // Both plans share evaluation settings, so trials of the shared cases are reused.
  assert.equal(withHeldOut.evaluation, without.evaluation);
});

test("adding a case leaves the trials of the other cases done", async () => {
  const before = await load();
  const stored = makePlan(before, [], { heldOut: false, discarded: new Set() }).tasks.map((task) =>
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
  const plan = makePlan(after, stored, { heldOut: false, discarded: new Set() });
  assert.equal(plan.trials.done, stored.length);
  assert.equal(plan.trials.toRun, after.variants.length);
  assert.ok(plan.tasks.every((task) => task.case.record.id === "added"));
});

const CHECK = ["[checks.correct]", 'stage = "answer"', 'type = "equals"', "key = true"].join("\n");

function loadWith(extra: string): Promise<Config> {
  return withProject(
    {
      "molabel.toml": `${configText({ run: ["node", "agent.mjs"], trials: 2, stages: ["answer", "notes"] })}\n${extra}`,
      "cases.jsonl": CASES_TEXT,
    },
    loadConfig,
  );
}

test("a config with no checks gives exactly the plan PR2 saved", async () => {
  const config = await loadWith("");
  // Pinned from the code before checks existed. A change here means a plan saved by an
  // earlier run would no longer be found.
  assert.equal(
    makePlan(config, [], { heldOut: false, discarded: new Set() }).key,
    "f21de005921b4b7549967171184bbb9fa004ceeeb0827db9381d0497ee7d38d0",
  );
  assert.equal(
    makePlan(config, [], { heldOut: true, discarded: new Set() }).key,
    "34d70122870272a65e989aaa8c09cf5410476a26b8cd6fa398b9cc3d09ddb965",
  );
});

test("with checks, each slot carries its check, and the trials stay the same", async () => {
  const before = await loadWith("");
  const config = await loadWith(CHECK);
  const [check] = config.checks;
  assert.ok(check);
  const plan = makePlan(config, [], { heldOut: false, discarded: new Set() });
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
  const old = makePlan(before, [], { heldOut: false, discarded: new Set() });
  assert.notEqual(plan.key, old.key);
  assert.equal(plan.evaluation, old.evaluation);
  // A trial stored under the plan without checks counts for the plan with them.
  const stored = trial(before, { variant: 0, case: 0, n: 1, attempt: 1, status: "complete" });
  assert.equal(makePlan(config, [stored], { heldOut: false, discarded: new Set() }).trials.done, 1);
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
  const plan = makePlan(config, stored, { heldOut: false, discarded });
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
