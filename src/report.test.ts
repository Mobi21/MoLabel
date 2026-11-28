import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_OK, EXIT_REGRESSION, runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { takeRunLock } from "./lock.ts";
import { CASES_TEXT, withProject } from "./project.test-data.ts";
import { type EvaluationSettings, evaluationHash, type VerdictValue } from "./records.ts";
import { evaluationDifference, makeReport, type Report, rates } from "./report.ts";
import { Store } from "./store.ts";

test("the three rates and the unknown share of a fixed set of verdicts", () => {
  const values: VerdictValue[] = [
    ...Array<VerdictValue>(6).fill({ type: "yes" }),
    ...Array<VerdictValue>(2).fill({ type: "no" }),
    ...Array<VerdictValue>(2).fill({ type: "unknown", reason: "timed out" }),
  ];
  assert.deepEqual(rates(values, 12), {
    slots: 12,
    graded: 10,
    yes: 6,
    no: 2,
    unknown: 2,
    passRate: 0.75,
    unknownShare: 0.2,
    ifUnknownFail: 0.6,
    ifUnknownPass: 0.8,
  });
  const allUnknown = rates([{ type: "unknown", reason: "no key" }], 1);
  assert.deepEqual(
    [
      allUnknown.passRate,
      allUnknown.unknownShare,
      allUnknown.ifUnknownFail,
      allUnknown.ifUnknownPass,
    ],
    [null, 1, 0, 1],
  );
  const none = rates([], 3);
  assert.deepEqual([none.graded, none.passRate, none.unknownShare], [0, null, null]);
});

/** Careful answers right. Sloppy answers "wrong" on case c2. */
const AGENT = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const settings = JSON.parse(process.env.MOLABEL_SETTINGS);
const answers = { c1: "planted-key-7f3a9c", c2: "4", c3: "6" };
const id = process.env.MOLABEL_CASE;
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), !settings.carry && id === "c2" ? "wrong" : answers[id]);
`;

const CLAIM = `
[claims.careful-wins]
text = "Careful answers right more often"
measure = "correct"
left = "careful"
right = "sloppy"
`;

function config(claims: string): string {
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    'stages = ["answer"]',
    "",
    "[variants.careful]",
    "carry = true",
    "",
    "[variants.sloppy]",
    "carry = false",
    "",
    "[checks.correct]",
    'stage = "answer"',
    'type = "equals"',
    "key = true",
    claims,
  ].join("\n");
}

async function cli(directory: string, ...args: string[]): Promise<string> {
  const result = await runCli(args, { cwd: directory });
  assert.equal(result.exitCode, EXIT_OK, result.stderr);
  return result.stdout;
}

function project(): Record<string, string> {
  return { "molabel.toml": config(CLAIM), "cases.jsonl": CASES_TEXT, "agent.mjs": AGENT };
}

test("report prints each variant's pass rate, and --json carries the same numbers", async () => {
  await withProject(project(), async (directory) => {
    await cli(directory, "run", "--go");
    const before = await cli(directory, "report");
    assert.match(before, /4 slots have no verdict/);
    await cli(directory, "grade");
    const text = await cli(directory, "report");
    assert.match(text, /^Plan [0-9a-f]{12}: 2 variants \(careful, sloppy\), 2 cases \(1 held out/);
    assert.match(text, /careful +2\/2 +100\.0% +0\/2 0\.0% +100\.0% +100\.0% +2\/2/);
    assert.match(text, /sloppy +1\/2 +50\.0% +0\/2 0\.0% +50\.0% +50\.0% +2\/2/);
    const report: Report = JSON.parse(await cli(directory, "report", "--json"));
    const [careful, sloppy] = report.checks[0]?.variants ?? [];
    assert.deepEqual([careful?.yes, careful?.graded, careful?.passRate], [2, 2, 1]);
    assert.deepEqual([sloppy?.yes, sloppy?.graded, sloppy?.passRate], [1, 2, 0.5]);
    assert.equal(report.claims.changed, false);
    assert.deepEqual(report.claims.list[0]?.measure, "correct");
    const wall = report.measurements.find((entry) => entry.name === "molabel.wall_s");
    assert.deepEqual(
      wall?.variants.map((row) => [row.variant, row.trials, (row.mean ?? -1) > 0]),
      [
        ["careful", 2, true],
        ["sloppy", 2, true],
      ],
    );
  });
});

test("held-out cases are left out of the report unless --held-out is given", async () => {
  await withProject(project(), async (directory) => {
    await cli(directory, "run", "--go", "--held-out");
    await cli(directory, "grade");
    const plain: Report = JSON.parse(await cli(directory, "report", "--json"));
    const held: Report = JSON.parse(await cli(directory, "report", "--json", "--held-out"));
    assert.equal(plain.checks[0]?.variants[0]?.slots, 2);
    assert.equal(held.checks[0]?.variants[0]?.slots, 3);
    assert.equal(held.checks[0]?.variants[0]?.yes, 3);
    assert.equal(plain.measurements[0]?.variants[0]?.trials, 2);
    assert.equal(held.measurements[0]?.variants[0]?.trials, 3);
  });
});

test("a report under changed claims says so in its first line", async () => {
  await withProject(project(), async (directory) => {
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    assert.match(await cli(directory, "report"), /^Plan /);
    // Moving a comment does not change the claims.
    writeFileSync(join(directory, "molabel.toml"), `# a comment\n${config(CLAIM)}`);
    assert.match(await cli(directory, "report"), /^Plan /);

    const edited = CLAIM.replace("more often", "always");
    writeFileSync(join(directory, "molabel.toml"), config(edited));
    const text = await cli(directory, "report");
    const firstLine = text.split("\n")[0] ?? "";
    assert.match(
      firstLine,
      /^Claims changed since the run started: it started under claims [0-9a-f]{12}, and this report reads claims [0-9a-f]{12}\.$/,
    );
    const report: Report = JSON.parse(await cli(directory, "report", "--json"));
    assert.equal(report.claims.changed, true);
    assert.notEqual(report.claims.atRunStart, report.claims.current);
    // A later run does not move the claims the results are read against.
    await cli(directory, "run", "--go");
    assert.match(await cli(directory, "report"), /^Claims changed since the run started/);
  });
});

test("report reads only: it takes no lock and creates no store", async () => {
  await withProject(project(), async (directory) => {
    const text = await cli(directory, "report");
    assert.match(text, /No run has started under these evaluation settings/);
    assert.equal(existsSync(join(directory, ".molabel")), false);
    await cli(directory, "run", "--go");
    const before = readFileSync(join(directory, ".molabel", "store.db"));
    await cli(directory, "report");
    assert.ok(readFileSync(join(directory, ".molabel", "store.db")).equals(before));
    assert.equal(existsSync(join(directory, ".molabel", "run.pid")), false);
  });
});

/** Cases each in their own group, each with its own key. Sloppy answers every case wrong. */
const WIDE_AGENT = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const settings = JSON.parse(process.env.MOLABEL_SETTINGS);
const id = process.env.MOLABEL_CASE;
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), settings.carry ? \`right \${id}\` : "wrong");
`;

function wideCases(cases: number): string {
  return Array.from({ length: cases }, (_, index) =>
    JSON.stringify({
      id: `w${index}`,
      input: `case ${index}`,
      key: `right w${index}`,
      group: `g${index}`,
    }),
  ).join("\n");
}

function wideProject(cases: number): Record<string, string> {
  const claims = `
[claims.sloppy-holds-up]
text = "Sloppy is as good"
measure = "correct"
left = "sloppy"
right = "careful"
`;
  return {
    "molabel.toml": config(claims),
    "cases.jsonl": wideCases(cases),
    "agent.mjs": WIDE_AGENT,
  };
}

async function decided(directory: string): Promise<Report["claims"]["list"][number]["decision"]> {
  const result = await runCli(["report", "--json"], { cwd: directory });
  const report: Report = JSON.parse(result.stdout);
  const decision = report.claims.list[0]?.decision;
  assert.ok(decision !== undefined);
  return decision;
}

test("a final worse exits with the regression code, and is recorded once", async () => {
  await withProject(wideProject(10), async (directory) => {
    await cli(directory, "run", "--go");
    // Graded nothing yet: interim, exit 0, and nothing stored.
    const interim = await runCli(["report"], { cwd: directory });
    assert.equal(interim.exitCode, EXIT_OK);
    assert.match(
      interim.stdout,
      /sloppy-holds-up: interim, no decision until the plan finishes: 20 slots to grade\./,
    );
    await cli(directory, "grade");
    const final = await runCli(["report"], { cwd: directory });
    assert.equal(final.exitCode, EXIT_REGRESSION, final.stderr);
    assert.match(final.stdout, /sloppy-holds-up: worse: sloppy is worse than careful on correct\./);
    assert.match(
      final.stdout,
      /sloppy minus careful: -100\.0 points, 95% interval -100\.0 to -100\.0; 10 groups \(10\.0 effective\); 10 of 10 slots paired; final result 1 for sloppy against careful on correct/,
    );
    // A second report finds the result stored: it writes nothing and counts it once.
    const before = readFileSync(join(directory, ".molabel", "store.db"));
    const again = await runCli(["report"], { cwd: directory });
    assert.equal(again.exitCode, EXIT_REGRESSION);
    assert.match(again.stdout, /final result 1 for sloppy/);
    assert.ok(readFileSync(join(directory, ".molabel", "store.db")).equals(before));
    assert.equal(existsSync(join(directory, ".molabel", "run.lock")), true);
  });
});

test("each finished plan adds one final result to its comparison", async () => {
  await withProject(wideProject(10), async (directory) => {
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    assert.equal((await decided(directory)).state, "decided");
    // Adding a case makes a new plan. Until it is run and graded it is interim, and it shows
    // the one final result the comparison already has.
    writeFileSync(join(directory, "cases.jsonl"), wideProject(11)["cases.jsonl"] as string);
    await cli(directory, "run", "--go");
    const interim = await decided(directory);
    assert.deepEqual(interim.state === "decided" ? [interim.result, interim.finals] : null, [
      "interim",
      1,
    ]);
    await cli(directory, "grade");
    const second = await decided(directory);
    assert.deepEqual(second.state === "decided" ? [second.result, second.finals] : null, [
      "worse",
      2,
    ]);
  });
});

test("a final result found while another molabel holds the project is printed, not recorded", async () => {
  await withProject(wideProject(10), async (directory) => {
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    const lock = takeRunLock(join(directory, ".molabel"));
    try {
      const held = await runCli(["report"], { cwd: directory });
      assert.equal(held.exitCode, EXIT_REGRESSION);
      assert.match(held.stdout, /sloppy-holds-up: worse: sloppy is worse than careful/);
      assert.match(
        held.stdout,
        /this final result is not recorded yet; 0 recorded final results for sloppy against careful on correct/,
      );
      assert.doesNotMatch(held.stdout, /final result 1/);
      assert.match(
        held.stdout,
        /1 final results are not recorded yet, because another molabel holds the project, so the final-result counts shown are of recorded results only/,
      );
      const json = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
      assert.equal(json.unrecorded, 1);
      assert.deepEqual(
        [json.claims.list[0].decision.recorded, json.claims.list[0].decision.finals],
        [false, 0],
      );
    } finally {
      lock.release();
    }
    const after = await runCli(["report", "--json"], { cwd: directory });
    assert.equal(JSON.parse(after.stdout).unrecorded, 0);
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.doesNotMatch(text, /not recorded/);
    assert.match(text, /final result 1 for sloppy against careful on correct/);
  });
});

test("a look another report stores between this report's read and its lock is counted", async () => {
  await withProject(wideProject(10), async (directory) => {
    // Two finished plans of one comparison: 10 cases, then 11. No report has run.
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    writeFileSync(join(directory, "cases.jsonl"), wideCases(11));
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    // This report reads the 11-case plan with no look stored. Before it takes the lock, a
    // report on the 10-case plan stores its own look, as another process could.
    const result = await runCli(["report"], {
      cwd: directory,
      reportLock: (folder) => {
        writeFileSync(join(directory, "cases.jsonl"), wideCases(10));
        const other = new Store(folder);
        try {
          const made = makeReport(loadConfig(directory), other, { heldOut: false });
          assert.equal(made.toRecord.length, 1);
          other.commit({ records: made.toRecord });
        } finally {
          other.close();
          writeFileSync(join(directory, "cases.jsonl"), wideCases(11));
        }
        return takeRunLock(folder);
      },
    });
    assert.equal(result.exitCode, EXIT_REGRESSION, result.stderr);
    assert.match(result.stdout, /final result 2 for sloppy against careful on correct/);
    const store = new Store(join(directory, ".molabel"));
    try {
      assert.equal(store.count("decision"), 2);
    } finally {
      store.close();
    }
  });
});

/** Two claims on one comparison with regression settings 0 and 1, in the given order. */
function twoClaims(order: readonly number[]): string {
  return order
    .map(
      (regressBy) => `
[claims.regress-${regressBy}]
text = "Sloppy is not worse by more than ${regressBy}"
measure = "correct"
left = "sloppy"
right = "careful"
regress_by = ${regressBy}
`,
    )
    .join("");
}

test("two claims on one comparison share one look, whatever their order", async () => {
  const bodies: unknown[] = [];
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    await withProject(
      { ...wideProject(10), "molabel.toml": config(twoClaims(order)) },
      async (directory) => {
        await cli(directory, "run", "--go");
        await cli(directory, "grade");
        // The first report stores the look, the second reads it back.
        for (let report = 0; report < 2; report += 1) {
          const result = await runCli(["report", "--json"], { cwd: directory });
          assert.equal(result.exitCode, EXIT_REGRESSION, result.stderr);
          const outcomes = Object.fromEntries(
            (JSON.parse(result.stdout) as Report).claims.list.map((claim) => [
              claim.name,
              claim.decision.state === "decided"
                ? [
                    claim.decision.result,
                    claim.decision.finals,
                    claim.decision.interval?.low,
                    claim.decision.interval?.high,
                  ]
                : claim.decision.state,
            ]),
          );
          assert.deepEqual(outcomes, {
            "regress-0": ["worse", 1, -1, -1],
            "regress-1": ["cannot tell", 1, -1, -1],
          });
        }
        const store = new Store(join(directory, ".molabel"));
        try {
          const looks = store.list("decision");
          assert.equal(looks.length, 1);
          bodies.push(looks[0]?.record);
        } finally {
          store.close();
        }
      },
    );
  }
  // The stored look holds evidence, not either claim's outcome, so the order changes nothing.
  assert.deepEqual(bodies[0], bodies[1]);
  assert.deepEqual(Object.keys((bodies[0] as { evidence: object }).evidence).sort(), [
    "againstBetter",
    "againstWorse",
    "allUnknown",
    "expected",
    "interval",
    "paired",
    "sizes",
  ]);
});

test("a plan no run has saved gives no decision", async () => {
  await withProject(wideProject(10), async (directory) => {
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    // A new check makes a plan that no run has saved.
    writeFileSync(
      join(directory, "molabel.toml"),
      `${wideProject(10)["molabel.toml"]}\n[checks.has-text]\nstage = "answer"\ntype = "contains"\nvalue = "r"\n`,
    );
    const text = await cli(directory, "report");
    assert.match(
      text,
      /sloppy-holds-up: no decision: no run has saved this plan\. molabel run --go saves it\./,
    );
  });
});

test("two variants whose trials ran under different evaluation settings are refused", () => {
  const base: EvaluationSettings = {
    run: ["node", "{project}/agent.mjs"],
    stages: ["answer"],
    cases: [],
    checks: [],
  };
  const other: EvaluationSettings = { ...base, run: ["node", "{project}/agent2.mjs"] };
  const staged: EvaluationSettings = { ...base, stages: ["answer", "usage"] };
  const settings = new Map(
    [base, other, staged].map((entry) => [evaluationHash(entry), entry] as const),
  );
  const side = (variant: string, ...evaluations: EvaluationSettings[]) => ({
    variant,
    evaluations: new Set(evaluations.map((entry) => evaluationHash(entry))),
  });
  const lookup = (hash: string) => settings.get(hash);
  assert.equal(evaluationDifference(side("a", base), side("b", base), lookup), null);
  assert.equal(
    evaluationDifference(side("a", base), side("b", other), lookup),
    'a and b ran under different evaluation settings: run command ["node","{project}/agent.mjs"] against ["node","{project}/agent2.mjs"]',
  );
  assert.equal(
    evaluationDifference(side("a", base), side("b", staged), lookup),
    'a and b ran under different evaluation settings: stages ["answer"] against ["answer","usage"]',
  );
  assert.match(
    evaluationDifference(side("a", base), side("b", other), () => undefined) ?? "",
    /^a and b ran under different evaluation settings: evaluation settings [0-9a-f]{12} and [0-9a-f]{12}$/,
  );
  assert.equal(
    evaluationDifference(side("a", base, other), side("b", base), lookup),
    "the trials of a ran under 2 different evaluation settings",
  );
});

test("a look made under another grader is counted, and its evidence is not read", async () => {
  await withProject(wideProject(10), async (directory) => {
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    const first = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const before = first.claims.list[0].decision;
    assert.equal(before.finals, 1);
    // The same comparison as looked at by an older grader, with evidence that says the opposite.
    const store = new Store(join(directory, ".molabel"));
    try {
      const [mine] = store.list("decision");
      assert.ok(mine);
      const flipped = (interval: { estimate: number; low: number; high: number } | null) =>
        interval === null
          ? null
          : { estimate: -interval.estimate, low: -interval.high, high: -interval.low };
      store.commit({
        records: [
          {
            ...mine.record,
            grader: "9".repeat(64),
            evidence: {
              ...mine.record.evidence,
              interval: flipped(mine.record.evidence.interval),
              againstBetter: flipped(mine.record.evidence.againstWorse),
              againstWorse: flipped(mine.record.evidence.againstBetter),
            },
          },
        ],
      });
    } finally {
      store.close();
    }
    const second = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const after = second.claims.list[0].decision;
    assert.equal(after.finals, 2);
    assert.equal(after.result, before.result);
    assert.deepEqual(after.interval, before.interval);
  });
});

test("a look stored before looks named their evaluation is still this plan's look", async () => {
  await withProject(wideProject(10), async (directory) => {
    await cli(directory, "run", "--go");
    await cli(directory, "grade");
    const config = loadConfig(directory);
    const store = new Store(join(directory, ".molabel"));
    try {
      const [look] = makeReport(config, store, { heldOut: false }).toRecord;
      assert.ok(look);
      assert.equal(look.evaluation, evaluationHash({ ...config.evaluation }));
      // Stored as PR4 stored it, with no evaluation.
      const { evaluation: _, ...before } = look;
      store.commit({ records: [before] });
      const report = makeReport(config, store, { heldOut: false });
      assert.deepEqual(report.toRecord, [], "the old look is read, not stored again");
      const decision = report.claims.list[0]?.decision;
      assert.ok(decision?.state === "decided");
      assert.deepEqual([decision.result, decision.finals, decision.recorded], ["worse", 1, true]);
    } finally {
      store.close();
    }
  });
});
