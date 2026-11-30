import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT_OK, runCli } from "./cli.ts";
import { loadConfig, parseCases } from "./config.ts";
import { withProject } from "./project.test-data.ts";
import { keyOf } from "./records.ts";
import { buildQueue } from "./review/queue.ts";
import { Store } from "./store.ts";
import { LineError } from "./toml.ts";

const DECLARED = ["answer", "detail"];

test("a case's stages must be declared stages, not empty, not repeated, and in declared order", () => {
  const bad: [unknown, RegExp][] = [
    [
      ["answer", "nope"],
      /cases\.jsonl:1: stages names nope, which is not a declared stage; declared: answer, detail/,
    ],
    [[], /stages must be a non-empty list of declared stage names/],
    ["answer", /stages must be a non-empty list/],
    [["answer", "answer"], /stages names a stage twice/],
    [["detail", "answer"], /stages must be in declared order: answer, detail/],
  ];
  for (const [stages, expected] of bad) {
    const line = JSON.stringify({ id: "c1", input: "x", stages });
    assert.throws(
      () => parseCases(line, "cases.jsonl", new Set(), DECLARED),
      (error: unknown) => error instanceof LineError && expected.test(error.message),
      JSON.stringify(stages),
    );
  }
  const [all, some] = parseCases(
    [
      JSON.stringify({ id: "a", input: "x" }),
      JSON.stringify({ id: "b", input: "y", stages: ["detail"] }),
    ].join("\n"),
    "cases.jsonl",
    new Set(),
    DECLARED,
  );
  assert.deepEqual(all?.stages, DECLARED);
  assert.equal(all?.record.stages, undefined);
  assert.deepEqual(some?.stages, ["detail"]);
});

test("a case with no stages keeps its key; a case's stage list is part of its key", () => {
  const [plain] = parseCases(
    JSON.stringify({ id: "a", input: "x", key: "k" }),
    "c",
    new Set(),
    DECLARED,
  );
  assert.ok(plain);
  const { stages: _, ...withoutField } = { ...plain.record, stages: undefined };
  assert.equal(plain.key, keyOf(withoutField));
  // Listing every stage is a different case from listing none, since it says something
  // different about the case if the declared stages change.
  const [all] = parseCases(
    JSON.stringify({ id: "a", input: "x", key: "k", stages: DECLARED }),
    "c",
    new Set(),
    DECLARED,
  );
  const [one] = parseCases(
    JSON.stringify({ id: "a", input: "x", key: "k", stages: ["answer"] }),
    "c",
    new Set(),
    DECLARED,
  );
  assert.ok(all && one);
  assert.notEqual(all.key, plain.key);
  assert.notEqual(one.key, all.key);
});

/**
 * An agent that writes only the stages MOLABEL_STAGES names: the answer, and a detail when the
 * case has one. The careful variant is right on every stage, the sloppy one on none. A check
 * command counts its runs in the project folder, so a check that must not run can be seen not
 * to.
 */
const AGENT = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const stages = JSON.parse(process.env.MOLABEL_STAGES);
const careful = JSON.parse(process.env.MOLABEL_SETTINGS).careful;
for (const stage of stages) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), careful ? "right" : "wrong");
}
`;
const CHECK = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.argv[2], "ran-" + process.pid), "");
const output = readFileSync(process.env.MOLABEL_OUTPUT_FILE, "utf8");
writeFileSync(process.env.MOLABEL_ANSWER_FILE, output === "right" ? "yes" : "no");
`;

function unevenFiles(cases: number): Record<string, string> {
  return {
    "molabel.toml": [
      `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
      'cases = "cases.jsonl"',
      'stages = ["answer", "detail"]',
      "[variants.careful]",
      "careful = true",
      "[variants.sloppy]",
      "careful = false",
      "[checks.detail-right]",
      'stage = "detail"',
      'type = "command"',
      `command = ${JSON.stringify([process.execPath, "{project}/check.mjs", "{project}/runs"])}`,
      "[checks.answer-right]",
      'stage = "answer"',
      'type = "equals"',
      'value = "right"',
      "[claims.careful-details]",
      'text = "careful gets details right"',
      'measure = "detail-right"',
      'left = "careful"',
      'right = "sloppy"',
      "[claims.careful-answers]",
      'text = "careful gets answers right"',
      'measure = "answer-right"',
      'left = "careful"',
      'right = "sloppy"',
    ].join("\n"),
    // Every third case has a detail stage; the rest have only an answer.
    "cases.jsonl": Array.from({ length: cases }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: String(index),
        family: `f${index}`,
        group: `g${index}`,
        ...(index % 3 === 0 ? {} : { stages: ["answer"] }),
      }),
    ).join("\n"),
    "agent.mjs": AGENT,
    "check.mjs": CHECK,
    "runs/.keep": "",
  };
}

test("uneven cases run only their stages, skip checks on stages they lack, and reach a final decision", async () => {
  await withProject(unevenFiles(30), async (directory) => {
    const ran = await runCli(["run", "--go", "--json"], { cwd: directory });
    assert.equal(ran.exitCode, EXIT_OK, ran.stderr);
    const facts = JSON.parse(ran.stdout);
    assert.deepEqual([facts.ran.complete, facts.ran.partial, facts.ran.failed], [60, 0, 0]);
    const graded = await runCli(["grade", "--json"], { cwd: directory });
    const summary = JSON.parse(graded.stdout);
    // 20 cases lack a detail stage, on 2 variants: 40 checks that do not apply.
    assert.equal(summary.notApplicable, 40);
    // The detail check command ran only for the 10 cases with a detail, once per output: 2.
    assert.equal(
      readdirSync(join(directory, "runs")).filter((name) => name.startsWith("ran-")).length,
      2,
    );
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const [details, answers] = report.claims.list;
    assert.equal(details.decision.state, "decided");
    assert.equal(details.decision.result, "better");
    assert.equal(details.decision.expected, 10);
    assert.equal(details.decision.leftOut, 20);
    assert.equal(answers.decision.result, "better");
    assert.equal(answers.decision.expected, 30);
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, true, JSON.stringify(status.blockers));
  });
});

test("a trial that writes a stage its case lacks fails and says so", async () => {
  const files = unevenFiles(3);
  files["agent.mjs"] = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
for (const stage of ["answer", "detail"]) writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), "right");
`;
  await withProject(files, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const store = new Store(join(directory, ".molabel"));
    try {
      const reasons = store
        .list("trial")
        .filter((entry) => entry.record.status === "failed")
        .map((entry) => entry.record.reason);
      assert.ok(reasons.length > 0);
      assert.match(
        reasons[0] ?? "",
        /^wrote stage detail, which case c[12] does not have; its stages: answer/,
      );
    } finally {
      store.close();
    }
  });
});

test("editing a case's stages runs its trials again instead of reusing them", async () => {
  await withProject(unevenFiles(3), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /0 to run/);
    const cases = loadConfig(directory).cases;
    const lines = cases.map((entry) =>
      JSON.stringify({
        id: entry.record.id,
        input: entry.input,
        family: entry.record.family,
        group: entry.record.group,
      }),
    );
    writeFileSync(join(directory, "cases.jsonl"), lines.join("\n"));
    // Cases c1 and c2 now have every stage: new cases, 2 trials each to run. c0 is unchanged.
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /4 to run/);
  });
});

test("a person check never shows an item from a case without its stage, and status asks for none", async () => {
  const files = unevenFiles(3);
  files["molabel.toml"] =
    `${files["molabel.toml"]}\n[checks.reads-well]\nby = "person"\nstage = "detail"\nquestion = "Is the detail clear?"\n`;
  await withProject(files, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const config = loadConfig(directory);
    const store = new Store(join(directory, ".molabel"));
    try {
      const { items, noOutput } = buildQueue(config, store);
      // Only case c0 has a detail; its two variants wrote different details.
      assert.equal(items.length, 2);
      assert.equal(noOutput.length, 0);
    } finally {
      store.close();
    }
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    const person = status.blockers.find(
      (blocker: { kind: string }) => blocker.kind === "needs-person",
    );
    assert.match(person?.message ?? "", /^2 slots of a person check/);
  });
});

/** One answer-only case with a claim on the detail check, and an agent that may always fail. */
function answerOnly(options: { failing?: boolean; judge?: boolean } = {}): Record<string, string> {
  const files = unevenFiles(1);
  files["cases.jsonl"] = JSON.stringify({ id: "c0", input: "0", stages: ["answer"] });
  if (options.failing) {
    files["agent.mjs"] = "process.exit(1);\n";
  }
  if (options.judge) {
    files["molabel.toml"] = (files["molabel.toml"] as string).replace(
      `[checks.detail-right]\nstage = "detail"\ntype = "command"\ncommand = ${JSON.stringify([process.execPath, "{project}/check.mjs", "{project}/runs"])}`,
      '[routes.judge]\ntype = "fake"\nscript = "judge.json"\n[checks.detail-right]\nby = "judge"\nstage = "detail"\nroute = "judge"\nquestion = "Is the detail right?"\nknown = "known.jsonl"',
    );
    files["judge.json"] = JSON.stringify({ replies: [{ error: "no judge should be asked" }] });
    files["known.jsonl"] = '{"output": "x", "answer": "yes"}\n';
  }
  return files;
}

test("a stage the case lacks is left out even when every attempt failed, and stays interim while retries remain", async () => {
  await withProject(answerOnly({ failing: true }), async (directory) => {
    const claimOf = async () =>
      JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout).claims.list[0]
        .decision;
    // One attempt of three: the trials can still be retried, so nothing is final yet.
    await runCli(["run", "--go"], { cwd: directory });
    assert.equal((await claimOf()).result, "interim");
    const early = JSON.parse(
      (await runCli(["gate", "--strict", "--json"], { cwd: directory })).stdout,
    );
    assert.equal(early.claims[0].fails, true);
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["run", "--go"], { cwd: directory });
    // Every attempt used: the detail slot is still left out, not missing, so the strict gate
    // does not fail its claim. (The answer claim is truly incomplete: its trials all failed.)
    assert.deepEqual(await claimOf(), { state: "nothing applies", leftOut: 1 });
    const gated = JSON.parse(
      (await runCli(["gate", "--strict", "--json"], { cwd: directory })).stdout,
    );
    const fails = Object.fromEntries(
      gated.claims.map((claim: { name: string; fails: boolean }) => [claim.name, claim.fails]),
    );
    assert.deepEqual(fails, { "careful-details": false, "careful-answers": true });
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, true);
    assert.match(status.notes.join(" "), /2 trials used all their attempts/);
  });
});

test("a judge whose check applies to no case needs no check, and nothing asks for one", async () => {
  await withProject(answerOnly({ judge: true }), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const graded = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    assert.deepEqual(graded.judges, [
      {
        check: "detail-right",
        status: "judge not needed: its check applies to no case",
        refused: false,
      },
    ]);
    assert.equal(graded.usage.calls, 0);
    const calibrated = await runCli(["calibrate"], { cwd: directory });
    assert.equal(calibrated.exitCode, EXIT_OK);
    assert.match(
      calibrated.stdout,
      /Check detail-right: judge not needed: its check applies to no case\./,
    );
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    assert.deepEqual(report.claims.list[0].decision, { state: "nothing applies", leftOut: 1 });
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, true, JSON.stringify(status.blockers));
    assert.equal((await runCli(["gate", "--strict"], { cwd: directory })).exitCode, EXIT_OK);
  });
});

test("the toy agent writes only the stages its case has", async () => {
  const fixture = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));
  const directory = join(mkdtempSync(join(tmpdir(), "molabel-toy-")), "toy-agent");
  cpSync(fixture, directory, { recursive: true });
  try {
    const lines = readFileSync(join(directory, "cases.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "");
    const first = JSON.parse(lines[0] as string);
    writeFileSync(
      join(directory, "cases.jsonl"),
      [
        JSON.stringify({ ...first, stages: ["usage"] }),
        JSON.stringify({ ...first, id: "only-answer", stages: ["answer"] }),
      ].join("\n"),
    );
    const ran = JSON.parse((await runCli(["run", "--go", "--json"], { cwd: directory })).stdout);
    assert.deepEqual([ran.ran.complete, ran.ran.failed], [4, 0]);
  } finally {
    rmSync(join(directory, ".."), { recursive: true, force: true });
  }
});

test("calibrate --json gives JSON for a judge that is not needed", async () => {
  await withProject(answerOnly({ judge: true }), async (directory) => {
    const calibrated = await runCli(["calibrate", "--json"], { cwd: directory });
    assert.equal(calibrated.exitCode, EXIT_OK);
    const parsed = JSON.parse(calibrated.stdout);
    assert.deepEqual(parsed.judges, [
      {
        check: "detail-right",
        result: { kind: "not needed" },
        status: "judge not needed: its check applies to no case",
      },
    ]);
    assert.equal(parsed.usage.calls, 0);
  });
});

test("a judge needed only by another split's case is needed by no command on this split", async () => {
  const files = answerOnly({ judge: true });
  files["molabel.toml"] = `${files["molabel.toml"]}\n[splits]\ntest = "open"\n`;
  // The only case with a detail is in the test split; the practice case has only an answer.
  files["cases.jsonl"] = [
    JSON.stringify({ id: "c0", input: "0", stages: ["answer"] }),
    JSON.stringify({ id: "c1", input: "1", split: "test" }),
  ].join("\n");
  await withProject(files, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const graded = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    assert.equal(graded.judges[0].refused, false);
    assert.equal(graded.usage.calls, 0);
    const calibrated = await runCli(["calibrate", "--json"], { cwd: directory });
    assert.equal(calibrated.exitCode, EXIT_OK);
    assert.equal(JSON.parse(calibrated.stdout).judges[0].result.kind, "not needed");
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, true, JSON.stringify(status.blockers));
    assert.equal((await runCli(["gate", "--strict"], { cwd: directory })).exitCode, EXIT_OK);
    // On the test split, its verdicts can be asked for, and every command needs the judge checked.
    await runCli(["run", "--go", "--split", "test"], { cwd: directory });
    const after = JSON.parse(
      (await runCli(["grade", "--json", "--split", "test"], { cwd: directory })).stdout,
    );
    assert.equal(after.judges[0].refused, true);
    const blockers = JSON.parse(
      (await runCli(["status", "--json", "--split", "test"], { cwd: directory })).stdout,
    ).blockers;
    assert.ok(blockers.some((blocker: { kind: string }) => blocker.kind === "judge-unchecked"));
    assert.notEqual(
      (await runCli(["calibrate", "--split", "test"], { cwd: directory })).exitCode,
      EXIT_OK,
    );
  });
});

test("gate --strict passes when no claim's check applies to any case, while status still reports the failed trials", async () => {
  const files = answerOnly({ failing: true });
  // Only the claim on the detail check, which this answer-only case does not have.
  files["molabel.toml"] = (files["molabel.toml"] as string).replace(
    /\n\[claims\.careful-answers\][\s\S]*$/,
    "",
  );
  await withProject(files, async (directory) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await runCli(["run", "--go"], { cwd: directory });
    }
    assert.equal((await runCli(["gate", "--strict"], { cwd: directory })).exitCode, EXIT_OK);
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.match(status.notes.join(" "), /2 trials used all their attempts/);
  });
});
