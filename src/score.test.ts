import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT_OK, runCli } from "./cli.ts";
import { fixtureReference } from "./compat.test-data.ts";
import { loadConfig } from "./config.ts";
import { grade } from "./grade.ts";
import { makePlan } from "./plan.ts";
import { withProject } from "./project.test-data.ts";
import { evaluationHash, hashText, keyOf } from "./records.ts";
import { count, makeReport, reportText } from "./report.ts";
import { Store } from "./store.ts";

test("a store and config with no score or na keep their pinned keys and report", async () => {
  // Pinned: a store and config that use neither scores nor "na" hold 339 records, with these
  // digests of their sorted keys and of the report text. A change here moves stored keys.
  const { keys, report } = await fixtureReference({
    loadConfig,
    makePlan,
    grade,
    makeReport,
    reportText,
    evaluationHash,
    hashText,
    keyOf,
    Store,
  });
  assert.equal(keys.length, 339);
  assert.equal(
    hashText(keys.join("\n")),
    "133407858ca4f272ec03951016195f47bf025ddd62974521dabb6ef6beab49af",
  );
  assert.equal(
    hashText(report),
    "786a28903f1d8792ff15bd2c0a01d704102ecbd38974534d61ed80d7cdd4d374",
  );
});

/**
 * An agent that writes, for its variant, the answer the case's input names: the input is
 * "left|right". A check command copies the output into its answer file, so each case decides
 * what each side's verdict is.
 */
const AGENT = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [left, right] = readFileSync(process.env.MOLABEL_INPUT, "utf8").split("|");
const side = JSON.parse(process.env.MOLABEL_SETTINGS).side;
const mine = side === "left" ? left : right;
// A side whose answer is FAIL is a trial that fails, which leaves it retries to run.
if (mine === "FAIL") process.exit(1);
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), side === "left" ? left : right);
`;
const CHECK = `
import { copyFileSync } from "node:fs";
copyFileSync(process.env.MOLABEL_OUTPUT_FILE, process.env.MOLABEL_ANSWER_FILE);
`;

function files(pairs: readonly string[]): Record<string, string> {
  return {
    "molabel.toml": [
      `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "[variants.left]",
      'side = "left"',
      "[variants.right]",
      'side = "right"',
      "[checks.points]",
      'stage = "answer"',
      'type = "command"',
      `command = ${JSON.stringify([process.execPath, "{project}/check.mjs"])}`,
      "[claims.left-scores-more]",
      'text = "left scores more"',
      'measure = "points"',
      'left = "left"',
      'right = "right"',
    ].join("\n"),
    "cases.jsonl": pairs
      .map((input, index) =>
        JSON.stringify({ id: `c${index + 1}`, input, family: `f${index}`, group: `g${index}` }),
      )
      .join("\n"),
    "agent.mjs": AGENT,
    "check.mjs": CHECK,
  };
}

test("a check command's answer may be yes, no, na or a score from 0 to 1; anything else is unknown", async () => {
  const answers = [
    "yes",
    "no",
    "na",
    "0",
    "1",
    "0.75",
    ".5",
    "1.0",
    "1.5",
    "1.00000000000000001",
    "1.000",
    "0010",
    "-0.2",
    "1e-1",
    "0.5x",
    "maybe",
  ];
  await withProject(files(answers.map((answer) => `${answer}|yes`)), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const store = new Store(`${directory}/.molabel`);
    try {
      const shown = new Map<string, string>();
      const config = loadConfig(directory);
      for (const { record } of store.list("verdict")) {
        const output = store.get("output", record.outputs[0] ?? "");
        const text = output === undefined ? "" : String(store.readContent(output.record.content));
        const value = record.value;
        shown.set(
          text,
          value.type === "score"
            ? `score ${value.score}`
            : value.type === "unknown"
              ? `unknown: ${value.reason}`
              : value.type,
        );
      }
      assert.equal(config.checks.length, 1);
      assert.deepEqual(Object.fromEntries(answers.map((answer) => [answer, shown.get(answer)])), {
        yes: "yes",
        no: "no",
        na: "na",
        "0": "score 0",
        "1": "score 1",
        "0.75": "score 0.75",
        ".5": "score 0.5",
        "1.0": "score 1",
        "1.5": "unknown: the check command wrote the score 1.5, which is above 1",
        "1.00000000000000001":
          "unknown: the check command wrote the score 1.00000000000000001, which is above 1",
        "1.000": "score 1",
        "0010": "unknown: the check command wrote the score 0010, which is above 1",
        "-0.2":
          'unknown: the check command wrote "-0.2" to its answer file, where yes, no, na or a number from 0 to 1 was expected',
        "1e-1":
          'unknown: the check command wrote "1e-1" to its answer file, where yes, no, na or a number from 0 to 1 was expected',
        "0.5x":
          'unknown: the check command wrote "0.5x" to its answer file, where yes, no, na or a number from 0 to 1 was expected',
        maybe:
          'unknown: the check command wrote "maybe" to its answer file, where yes, no, na or a number from 0 to 1 was expected',
      });
    } finally {
      store.close();
    }
  });
});

test("a decision on yes, no, scores and slots the check does not apply to, worked by hand", async () => {
  // Each case is its own family and group. Left minus right per family:
  //   c1 yes|no      +1
  //   c2 0.75|0.25   +0.5
  //   c3 na|yes      left out: the check does not apply on one side
  //   c4 0.5|0.5      0
  //   c5 no|yes      -1
  //   c6 1|0.5       +0.5
  //   c7 yes|yes      0
  // Six slots compared, none missing and none unknown: the mean is (1 + 0.5 + 0 - 1 + 0.5 + 0)
  // / 6 = 1/6. Left's pass line adds 1 + 0.75 + 0.5 + 0 + 1 + 1 = 4.25 over its 6 applying
  // slots; right's adds 0 + 0.25 + 1 + 0.5 + 1 + 0.5 + 1 = 4.25 over 7.
  const pairs = ["yes|no", "0.75|0.25", "na|yes", "0.5|0.5", "no|yes", "1|0.5", "yes|yes"];
  await withProject(files(pairs), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const graded = await runCli(["grade"], { cwd: directory });
    assert.match(
      graded.stdout,
      /Graded 14 checks on trials: 5 yes, 2 no, 0 unknown, 6 scored, 1 not applying/,
    );
    const result = await runCli(["report", "--json"], { cwd: directory });
    const report = JSON.parse(result.stdout);
    const decision = report.claims.list[0].decision;
    assert.equal(decision.state, "decided");
    assert.equal(decision.expected, 6);
    assert.equal(decision.paired, 6);
    assert.ok(
      Math.abs(decision.interval.estimate - 1 / 6) < 1e-12,
      String(decision.interval.estimate),
    );
    // Six effective groups: enough to decide, few enough to be marked weak.
    assert.equal(decision.weak, true);
    const [left, right] = report.checks[0].variants;
    assert.deepEqual([left.slots, left.yes, left.no, left.notApplicable], [6, 4.25, 1.75, 1]);
    assert.deepEqual(
      [right.slots, right.yes, right.no, right.notApplicable],
      [7, 4.25, 2.75, undefined],
    );
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.match(
      text,
      /The check does not apply to 1 of left's and 0 of right's, which its row leaves out; a claim leaves a slot out when it does not apply on one side or both/,
    );
    assert.match(text, /1 slots left out because the check does not apply on one side or both/);
    assert.match(text, /left {3}4\.25\/6\.00|left\s+4\.25\/6/);
  });
});

test("when the check applies to no slot, the claim cannot tell and says why, and gate passes", async () => {
  await withProject(files(["na|yes", "no|na", "na|na"]), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    assert.deepEqual(report.claims.list[0].decision, { state: "nothing applies", leftOut: 3 });
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.match(
      text,
      /left-scores-more: cannot tell: the check does not apply to any of its 3 slots, so there is nothing to compare\./,
    );
    for (const flags of [[], ["--strict"]]) {
      const gated = await runCli(["gate", ...flags], { cwd: directory });
      assert.equal(gated.exitCode, EXIT_OK, gated.stdout);
    }
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, true);
    const exported = await runCli(["export"], { cwd: directory });
    assert.match(exported.stdout, /"value":\{"type":"na"\}/);
    const markdown = await runCli(["export", "--markdown"], { cwd: directory });
    assert.match(markdown.stdout, /cannot tell: the check does not apply/);
  });
});

test("a claim whose only slot the check does not apply to stays interim while a trial can still be retried", async () => {
  // Left answers na; right's trial fails and has attempts left. Nothing is final yet, so the
  // strict gate must fail with 6, as status says, until the retry has run.
  await withProject(files(["na|FAIL"]), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, false);
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    assert.equal(report.claims.list[0].decision.state, "decided");
    assert.equal(report.claims.list[0].decision.result, "interim");
    const strict = await runCli(["gate", "--strict"], { cwd: directory });
    assert.equal(strict.exitCode, 6, strict.stdout);
    assert.equal((await runCli(["gate"], { cwd: directory })).exitCode, EXIT_OK);
  });
});

test("the claim counts each pair left out once, and each variant's row counts its own outputs", async () => {
  await withProject(files(["na|yes", "no|na", "na|na"]), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    assert.deepEqual(report.claims.list[0].decision, { state: "nothing applies", leftOut: 3 });
    // Left's own outputs: na, no, na. Right's: yes, na, na.
    const [left, right] = report.checks[0].variants;
    assert.deepEqual([left.notApplicable, left.graded, left.slots], [2, 1, 1]);
    assert.deepEqual([right.notApplicable, right.graded, right.slots], [2, 1, 1]);
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.match(text, /does not apply to any of its 3 slots/);
    assert.match(
      text,
      /Each row counts that variant's own outputs\. The check does not apply to 2 of left's and 2 of right's/,
    );
    assert.doesNotMatch(text, /4 slots/);
  });
});

test("decimal scores count whole verdicts, so a graded report asks for no more grading", async () => {
  // 0.3 + 0.3 + 0.3 is 0.8999999999999999 as a plain float sum; the counts must stay 3.
  await withProject(files(["0.3|yes", "0.3|yes", "0.3|yes"]), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const [left] = report.checks[0].variants;
    assert.equal(left.graded, 3);
    assert.equal(left.slots, 3);
    assert.ok(Math.abs(left.yes - 0.9) < 1e-15, String(left.yes));
    assert.equal(report.unfinished.ungraded, 0);
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.doesNotMatch(text, /slots have no verdict|e-16|9999999/);
    assert.match(text, /^ {2}left +0\.9\/3 +30\.0%/m);
    assert.match(text, /3\/3$/m);
  });
});

test("a printed sum of shares is cut, never rounded above the count it is out of", () => {
  assert.equal(count(10005.899940000001), "10005.89");
  assert.equal(count(0.99996), "0.99");
  assert.equal(count(0.29), "0.29");
  assert.equal(count(4.25), "4.25");
  assert.equal(count(0.9), "0.9");
  assert.equal(count(3), "3");
});
