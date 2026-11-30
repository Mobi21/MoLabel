import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { keepTogether } from "./grade.ts";
import { withProject } from "./project.test-data.ts";
import { asPage, raw, reviewFiles } from "./review/review.test-data.ts";
import { type QueueState, startReview } from "./review/server.ts";
import { Store } from "./store.ts";

/** An agent that writes the input's answers for its variant, and a check that reads them. */
const AGENT = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const sides = JSON.parse(readFileSync(process.env.MOLABEL_INPUT, "utf8"));
const side = JSON.parse(process.env.MOLABEL_SETTINGS).side;
for (const stage of JSON.parse(process.env.MOLABEL_STAGES)) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), JSON.stringify(sides[side]));
}
`;
const CHECK = `
import { readFileSync, writeFileSync } from "node:fs";
const said = JSON.parse(readFileSync(process.env.MOLABEL_OUTPUT_FILE, "utf8"));
const answers = {};
for (const part of JSON.parse(readFileSync(process.env.MOLABEL_PARTS_FILE, "utf8"))) {
  if (part.id in said) answers[part.id] = said[part.id];
}
writeFileSync(process.env.MOLABEL_ANSWER_FILE, JSON.stringify(answers));
`;

function config(extra: readonly string[] = [], stages = '["answer"]'): string {
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    `stages = ${stages}`,
    "[variants.left]",
    'side = "left"',
    "[variants.right]",
    'side = "right"',
    "[checks.points]",
    'stage = "answer"',
    'type = "command"',
    'parts = "points"',
    `command = ${JSON.stringify([process.execPath, "{project}/check.mjs"])}`,
    "[claims.left-covers-more]",
    'text = "left covers more"',
    'measure = "points"',
    'left = "left"',
    'right = "right"',
    ...extra,
  ].join("\n");
}

/** Eight cases, each its own family and group. Left says yes to p1, right to q1. */
function cases(points: readonly string[]): string {
  return Array.from({ length: 8 }, (_, index) =>
    JSON.stringify({
      id: `c${index}`,
      input: JSON.stringify({ left: { p1: "yes", q1: "no" }, right: { p1: "no", q1: "yes" } }),
      family: `f${index}`,
      group: `g${index}`,
      parts: { points: points.map((id) => ({ id })) },
    }),
  ).join("\n");
}

function project(points: readonly string[], extra: readonly string[] = []): Record<string, string> {
  return {
    "molabel.toml": config(extra),
    "cases.jsonl": cases(points),
    "agent.mjs": AGENT,
    "check.mjs": CHECK,
  };
}

const claim = async (directory: string) =>
  JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout).claims.list[0]
    .decision;

test("a stored look is not reused once the parts it was decided from change", async () => {
  await withProject(project(["p1"]), async (directory) => {
    for (const step of [["run", "--go"], ["grade"]]) {
      await runCli(step, { cwd: directory });
    }
    const before = await claim(directory);
    assert.equal(before.result, "better");
    assert.equal(before.recorded, true);
    // Rename the part: now right says yes to the one point graded on every case.
    writeFileSync(join(directory, "cases.jsonl"), cases(["q1"]));
    // What the look would be decided from changed, so it is a new look; no trial reruns.
    const plan = await runCli(["run", "--go", "--json"], { cwd: directory });
    assert.equal(JSON.parse(plan.stdout).ran.ran, 0);
    await runCli(["grade"], { cwd: directory });
    const after = await claim(directory);
    assert.equal(after.result, "worse");
    assert.ok(after.interval.estimate < 0);
  });
});

test("a stored look is not reused once its trials are discarded and rerun with other outputs", async () => {
  await withProject(project(["p1"]), async (directory) => {
    for (const step of [["run", "--go"], ["grade"]]) {
      await runCli(step, { cwd: directory });
    }
    const before = await claim(directory);
    assert.equal(before.result, "better");
    assert.equal(before.recorded, true);
    // Set every trial aside, and rerun them with each variant writing the other's answers.
    const store = new Store(join(directory, ".molabel"));
    const trials = store.all().filter((stored) => stored.record.kind === "trial");
    store.commit({
      contents: [],
      records: trials.map((stored) => ({
        v: 1,
        kind: "discard" as const,
        trial: stored.key,
        reason: "test",
      })),
    });
    store.close();
    assert.equal(trials.length, 16);
    writeFileSync(
      join(directory, "agent.mjs"),
      AGENT.replace(
        "JSON.parse(process.env.MOLABEL_SETTINGS).side",
        'JSON.parse(process.env.MOLABEL_SETTINGS).side === "left" ? "right" : "left"',
      ),
    );
    const rerun = await runCli(["run", "--go", "--json"], { cwd: directory });
    assert.equal(JSON.parse(rerun.stdout).ran.ran, trials.length);
    await runCli(["grade"], { cwd: directory });
    const after = await claim(directory);
    assert.equal(after.result, "worse");
    assert.equal(after.finals, 2, "the rerun evidence is a second look");
  });
});

test("a person's corrected answers after a stored look give a new look", async () => {
  await withProject(reviewFiles(), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const answerAll = async (prefer: "L" | "R") => {
      const store = new Store(join(directory, ".molabel"));
      const session = await startReview({
        config: loadConfig(directory),
        store,
        reviewer: "pat",
        seed: 1,
      });
      try {
        const ids = (await raw(session.port, "/api/next", { headers: asPage(session) })).body;
        let state = JSON.parse(ids) as QueueState;
        const seen: string[] = [];
        while (state.item !== null) {
          seen.push(state.item.id);
          const answer =
            (state.item.output ?? "").includes(`side ${prefer}`) ||
            (state.item.output ?? "").includes("same")
              ? "yes"
              : "no";
          state = JSON.parse(
            (
              await raw(session.port, "/api/answer", {
                method: "POST",
                headers: asPage(session),
                body: { id: state.item.id, answer, note: null },
              })
            ).body,
          );
        }
        return seen;
      } finally {
        await session.close();
        store.close();
      }
    };
    const ids = await answerAll("L");
    const first = await claim(directory);
    assert.equal(first.recorded, true);
    assert.ok(first.interval === null || first.estimate > 0 || first.interval.estimate > 0);
    // Every answer is changed to prefer the right side.
    const store = new Store(join(directory, ".molabel"));
    const session = await startReview({
      config: loadConfig(directory),
      store,
      reviewer: "pat",
      seed: 1,
    });
    try {
      for (const id of ids) {
        const item = JSON.parse(
          (await raw(session.port, `/api/item/${id}`, { headers: asPage(session) })).body,
        ).item;
        const answer =
          (item.output as string).includes("side R") || (item.output as string).includes("same")
            ? "yes"
            : "no";
        await raw(session.port, "/api/answer", {
          method: "POST",
          headers: asPage(session),
          body: { id, answer, note: null },
        });
      }
    } finally {
      await session.close();
      store.close();
    }
    const second = await claim(directory);
    assert.equal(second.finals, 2, "the corrected evidence is a second look");
    assert.ok(second.interval.estimate < 0, JSON.stringify(second.interval));
  });
});

test("in a git project, editing a part or molabel.toml reruns no trial; a key edit reruns its cases", async () => {
  await withProject(project(["p1"]), async (directory) => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: directory, stdio: "ignore" });
    git("init", "-q");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", ".");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
    await runCli(["run", "--go"], { cwd: directory });
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /16 done, 0 to run/);
    writeFileSync(join(directory, "cases.jsonl"), cases(["q1"]));
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /16 done, 0 to run/);
    // A check or claim edit in molabel.toml only grades: no trial reruns.
    writeFileSync(join(directory, "molabel.toml"), config(["improve_by = 0.05"]));
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /16 done, 0 to run/);
    // A key is part of its case's identity, so editing it makes new cases and runs them, in
    // git or not: here every case's key changes, so all 16 trials run.
    const withKeys = readFileSync(join(directory, "cases.jsonl"), "utf8")
      .split("\n")
      .map((line) => JSON.stringify({ ...JSON.parse(line), key: "edited" }))
      .join("\n");
    writeFileSync(join(directory, "cases.jsonl"), withKeys);
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /0 done, 16 to run/);
    writeFileSync(join(directory, "cases.jsonl"), cases(["q1"]));
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /16 done, 0 to run/);
    // An edit to the code still reruns everything.
    writeFileSync(join(directory, "agent.mjs"), `${AGENT}\n// edited\n`);
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /0 done, 16 to run/);
  });
});

test("an unchecked judge on parts does not hold another check's claim", async () => {
  const files = project(
    ["p1"],
    [
      "[routes.judge]",
      'type = "fake"',
      'script = "judge.json"',
      "[checks.judged]",
      'by = "judge"',
      'stage = "answer"',
      'route = "judge"',
      'parts = "points"',
      'question = "Does it cover the point?"',
      'known = "known.jsonl"',
    ],
  );
  files["judge.json"] = JSON.stringify({ replies: [{ error: "never asked" }] });
  files["known.jsonl"] = '{"output": "x", "answer": "yes", "part": {"id": "k"}}\n';
  await withProject(files, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const decision = await claim(directory);
    assert.equal(decision.state, "decided");
    assert.notEqual(decision.result, "interim");
    assert.equal(decision.result, "better");
  });
});

test("a parts row counts parts, and a slot the check does not apply to is counted apart", async () => {
  const files = project(["p1", "p2", "p3"]);
  files["molabel.toml"] = config([], '["answer", "detail"]').replace(
    '[checks.points]\nstage = "answer"',
    '[checks.points]\nstage = "detail"',
  );
  // Case c0 lacks the detail stage; the other seven have it.
  files["cases.jsonl"] = (files["cases.jsonl"] as string)
    .split("\n")
    .map((line, index) =>
      index === 0 ? JSON.stringify({ ...JSON.parse(line), stages: ["answer"] }) : line,
    )
    .join("\n");
  await withProject(files, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const [left] = report.checks[0].variants;
    // Seven cases with three parts each: 21 parts, all graded. c0 is a slot, not parts.
    assert.deepEqual(
      [left.slots, left.graded, left.notApplicable, left.slotsLeftOut],
      [21, 21, undefined, 1],
    );
    assert.equal(report.unfinished.ungraded, 0);
  });
});

test("known-answer items must match the check: a part each for a parts judge, none otherwise", async () => {
  const judged = (parts: boolean) => [
    "[routes.judge]",
    'type = "fake"',
    'script = "judge.json"',
    "[checks.judged]",
    'by = "judge"',
    'stage = "answer"',
    'route = "judge"',
    ...(parts ? ['parts = "points"'] : []),
    'question = "Is it good?"',
    'known = "known.jsonl"',
  ];
  const withPart = '{"output": "x", "answer": "yes", "part": {"id": "k"}}\n';
  const without = '{"output": "x", "answer": "yes"}\n';
  for (const [parts, known, expected] of [
    [false, withPart, /line 1 has a "part", and its check grades whole outputs/],
    [true, without, /line 1 has no "part", and its check grades parts/],
  ] as const) {
    const files = project(["p1"], judged(parts));
    files["judge.json"] = JSON.stringify({ replies: [{ text: "{}" }] });
    files["known.jsonl"] = known;
    await withProject(files, async (directory) => {
      const calibrated = await runCli(["calibrate"], { cwd: directory });
      assert.notEqual(calibrated.exitCode, 0);
      assert.match(calibrated.stdout, expected);
    });
  }
});

test("batches keep one slot's parts together", () => {
  // Two outputs of two parts with a batch of three: one call each, never three parts across two.
  assert.deepEqual(
    keepTogether(["a1", "a2", "b1", "b2"], 3, (item) => item[0]),
    [
      ["a1", "a2"],
      ["b1", "b2"],
    ],
  );
  // An output with more parts than the batch is split; smaller ones share a call when they fit.
  assert.deepEqual(
    keepTogether(["a1", "b1", "c1", "c2", "c3", "c4"], 3, (item) => item[0]),
    [["a1", "b1"], ["c1", "c2", "c3"], ["c4"]],
  );
});

test("cases with the same output bytes but other parts are batched apart", async () => {
  const files = project(
    [],
    [
      "[routes.judge]",
      'type = "fake"',
      'script = "judge.json"',
      "[checks.judged]",
      'by = "judge"',
      'stage = "answer"',
      'route = "judge"',
      'parts = "points"',
      "batch = 3",
      'question = "Does it cover the point?"',
      'known = "known.jsonl"',
    ],
  );
  // Both cases write {} on both sides, so every output has the same bytes.
  files["cases.jsonl"] = ["c0", "c1", "c2"]
    .map((id, index) =>
      JSON.stringify({
        id,
        input: JSON.stringify({ left: {}, right: {} }),
        parts: { points: [{ id: `${id}a` }, { id: `${id}b` }] },
        family: id,
        group: `g${index}`,
      }),
    )
    .join("\n");
  const all = (answer: string) =>
    JSON.stringify({
      verdicts: [1, 2, 3].map((item) => ({ item, answer, reason: "r" })),
    });
  files["judge.json"] = JSON.stringify({
    replies: [{ when: "KNOWN-NO", text: all("no") }, { text: all("yes") }],
  });
  files["known.jsonl"] = [..."yyyyyy", ..."nnnnnn"]
    .map((letter) => (letter === "y" ? "yes" : "no"))
    .map((answer, index) =>
      JSON.stringify({
        output: `KNOWN-${answer.toUpperCase()} ${index}`,
        answer,
        part: { id: "k" },
      }),
    )
    .join("\n");
  await withProject(files, async (directory) => {
    const calls = () => {
      const store = new Store(join(directory, ".molabel"));
      try {
        return store.count("usage");
      } finally {
        store.close();
      }
    };
    await runCli(["run", "--go"], { cwd: directory });
    const calibrated = await runCli(["calibrate"], { cwd: directory });
    assert.equal(calibrated.exitCode, 0, calibrated.stdout);
    const before = calls();
    await runCli(["grade"], { cwd: directory });
    // Each case's two parts go in one call: three calls. Grouped by output bytes alone, the six
    // parts would be one group, split into two calls of three that mix cases.
    assert.equal(calls() - before, 3);
  });
});
