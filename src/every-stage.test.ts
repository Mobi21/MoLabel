import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_CONFIG, EXIT_OK, runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { withProject } from "./project.test-data.ts";
import { Store } from "./store.ts";

const lines = (rows: readonly object[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

function config(stage: string, extra: readonly string[] = []): string {
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    'stages = ["r1", "r2", "r3"]',
    "[variants.agent]",
    'side = "agent"',
    "[variants.plain]",
    'side = "plain"',
    "[checks.covers]",
    `stage = ${stage}`,
    'type = "command"',
    'parts = "lines"',
    `command = ${JSON.stringify([process.execPath, "{project}/check.mjs"])}`,
    "[claims.agent-covers-more]",
    'text = "agent covers more"',
    'measure = "covers"',
    'left = "agent"',
    'right = "plain"',
    ...extra,
  ].join("\n");
}

/**
 * Eight cases, each its own family and group. Even cases have one request, r1, with two lines;
 * odd cases have three requests: r1 with one line, r2 with four, r3 with one.
 */
function cases(): string {
  return Array.from({ length: 8 }, (_, index) =>
    JSON.stringify({
      id: `c${index}`,
      input: `input ${index}`,
      family: `f${index}`,
      group: `g${index}`,
      ...(index % 2 === 0 ? { stages: ["r1"] } : {}),
      parts: {
        lines:
          index % 2 === 0
            ? [{ id: "a" }, { id: "b" }]
            : [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
      },
    }),
  ).join("\n");
}

/**
 * Rows for the uneven cases. On an odd case each request carries only the lines it has: r1 the
 * part "a", r2 all four, r3 the part "a"; every other part of a request is "na".
 */
function rows(): object[] {
  const out: object[] = [];
  for (let index = 0; index < 8; index += 1) {
    const requests =
      index % 2 === 0 ? { r1: ["a", "b"] } : { r1: ["a"], r2: ["a", "b", "c", "d"], r3: ["a"] };
    for (const variant of ["agent", "plain"]) {
      for (const [stage, present] of Object.entries(requests)) {
        for (const part of ["a", "b", "c", "d"].slice(0, index % 2 === 0 ? 2 : 4)) {
          // agent says yes to every line; plain says yes to r2's lines only, and to "a" of r1
          // on even cases.
          const value = !present.includes(part)
            ? "na"
            : variant === "agent" || stage === "r2" || (index % 2 === 0 && part === "a")
              ? "yes"
              : "no";
          out.push({
            source: "lab",
            case: `c${index}`,
            variant,
            repeat: 1,
            stage,
            check: "covers",
            part,
            value,
          });
        }
      }
    }
  }
  return out;
}

test("a check on every stage averages lines into stages, then stages into a case, by hand", async () => {
  await withProject(
    { "molabel.toml": config('"*"'), "cases.jsonl": cases() },
    async (directory) => {
      writeFileSync(join(directory, "rows.jsonl"), lines(rows()));
      const imported = await runCli(["import", "rows.jsonl", "--json"], { cwd: directory });
      assert.equal(imported.exitCode, EXIT_OK, imported.stderr);
      const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
      const decision = report.claims.list[0].decision;
      // Even case: one request, agent 2/2, plain 1/2: difference 0.5.
      // Odd case: r1 agent 1 against plain 0, r2 1 against 1, r3 1 against 0, so the mean of
      // the three request differences is (1 + 0 + 1) / 3 = 2/3. Pooling the six lines instead
      // would give 2/6 = 1/3.
      // The estimate is the mean over the eight families: (4 * 0.5 + 4 * 2/3) / 8 = 7/12.
      assert.ok(Math.abs(decision.interval.estimate - 7 / 12) < 1e-12, JSON.stringify(decision));
      // Four cases of one request and four of three: 16 slots, every one paired.
      assert.equal(decision.expected, 16);
      assert.equal(decision.paired, 16);
      assert.equal(decision.result, "better");
      const text = (await runCli(["report"], { cwd: directory })).stdout;
      assert.match(text, /Check covers, on stages r1, r2, r3, by part of lines/);
    },
  );
});

test("a list of stages reads only those, and import rows are required only for stages the case has", async () => {
  await withProject(
    { "molabel.toml": config('["r1", "r2"]'), "cases.jsonl": cases() },
    async (directory) => {
      // r3 is not read: a row on it is refused, and none is needed.
      const withR3 = rows();
      writeFileSync(join(directory, "r3.jsonl"), lines(withR3));
      const refused = await runCli(["import", "r3.jsonl"], { cwd: directory });
      assert.equal(refused.exitCode, EXIT_CONFIG);
      assert.match(
        refused.stderr,
        /names check covers on stage r3, but the check reads stages r1, r2/,
      );
      const read = withR3.filter((row) => (row as { stage: string }).stage !== "r3");
      writeFileSync(join(directory, "rows.jsonl"), lines(read));
      const imported = await runCli(["import", "rows.jsonl"], { cwd: directory });
      assert.equal(imported.exitCode, EXIT_OK, imported.stderr);
      // A stage a case has must have its rows: drop r2 of c1.
      const short = read.filter(
        (row) =>
          !((row as { case: string }).case === "c1" && (row as { stage: string }).stage === "r2"),
      );
      writeFileSync(join(directory, "short.jsonl"), lines(short));
      await withProject(
        {
          "molabel.toml": config('["r1", "r2"]'),
          "cases.jsonl": cases(),
          "short.jsonl": lines(short),
        },
        async (fresh) => {
          const missing = await runCli(["import", "short.jsonl"], { cwd: fresh });
          assert.equal(missing.exitCode, EXIT_CONFIG);
          assert.match(
            missing.stderr,
            /starts agent on case c1, repeat 1, but no row gives check covers, part a/,
          );
        },
      );
    },
  );
});

const AGENT = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const side = JSON.parse(process.env.MOLABEL_SETTINGS).side;
for (const stage of JSON.parse(process.env.MOLABEL_STAGES)) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), side === "agent" || stage === "r2" ? "ok" : "bad");
}
`;

test("grade answers a check on every stage once per stage the case has", async () => {
  const files = {
    "molabel.toml": [
      `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
      'cases = "cases.jsonl"',
      'stages = ["r1", "r2", "r3"]',
      "[variants.agent]",
      'side = "agent"',
      "[variants.plain]",
      'side = "plain"',
      "[checks.ok]",
      'stage = "*"',
      'type = "equals"',
      'value = "ok"',
      "[claims.agent-is-ok]",
      'text = "agent is ok more often"',
      'measure = "ok"',
      'left = "agent"',
      'right = "plain"',
    ].join("\n"),
    "cases.jsonl": cases(),
    "agent.mjs": AGENT,
  };
  await withProject(files, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const graded = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    // 4 cases of one stage and 4 of three, on 2 variants: 32 slots graded. agent is ok on all
    // 16; plain only on r2 of the 4 odd cases.
    assert.equal(graded.graded, 32);
    assert.equal(graded.yes, 20);
    const decision = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout)
      .claims.list[0].decision;
    // Even cases: r1 1 against 0. Odd cases: r1 1-0, r2 1-1, r3 1-0, so 2/3. Mean 5/6.
    assert.ok(Math.abs(decision.interval.estimate - 5 / 6) < 1e-12, JSON.stringify(decision));
    assert.equal(decision.paired, 16);
  });
});

test("a check on one stage keeps its keys; a check on several stages has keys of its own", async () => {
  const base = { "cases.jsonl": cases() };
  const keys = async (stage: string) =>
    withProject({ ...base, "molabel.toml": config(stage) }, (directory) => {
      const check = loadConfig(directory).checks[0];
      assert.ok(check !== undefined);
      return { key: check.key, grader: check.graderKey, stages: check.stages };
    });
  const one = await keys('"r1"');
  assert.equal(one.stages, undefined);
  const every = await keys('"*"');
  const list = await keys('["r1", "r2", "r3"]');
  assert.deepEqual(every.stages, ["r1", "r2", "r3"]);
  assert.notEqual(every.key, one.key);
  assert.notEqual(every.grader, one.grader);
  // "*" and the full list are written differently, so they are different checks.
  assert.notEqual(every.key, list.key);
});

test("a person check on several stages, and a bad list of stages, are refused at their line", async () => {
  for (const [stage, extra, expected] of [
    ['"*"', [], null],
    ['["r2", "r1"]', [], /checks\.covers\.stage must list stages in declared order: r1, r2/],
    ['["r1", "r9"]', [], /checks\.covers\.stage names r9, which is not a declared stage/],
    ['["r1", "r1"]', [], /checks\.covers\.stage names a stage twice/],
    [
      '"r1"',
      ["[checks.fine]", 'by = "person"', 'stage = "*"', 'question = "Fine?"'],
      /checks\.fine\.stage must name one declared stage: a person check reads one stage/,
    ],
  ] as const) {
    await withProject(
      { "molabel.toml": config(stage, extra), "cases.jsonl": cases() },
      async (directory) => {
        const result = await runCli(["status", "--json"], { cwd: directory });
        if (expected === null) {
          assert.doesNotMatch(result.stdout, /config-error/);
        } else {
          assert.match(result.stdout, expected);
        }
      },
    );
  }
});

const SAME = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
for (const stage of JSON.parse(process.env.MOLABEL_STAGES)) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), "same");
}
`;
// Yes on stage a, no on stage b, for the whole output or for every part.
const BY_STAGE = `import { readFileSync, writeFileSync } from "node:fs";
const answer = process.env.MOLABEL_STAGE === "a" ? "yes" : "no";
if (process.env.MOLABEL_PARTS_FILE) {
  const answers = {};
  for (const part of JSON.parse(readFileSync(process.env.MOLABEL_PARTS_FILE, "utf8"))) answers[part.id] = answer;
  writeFileSync(process.env.MOLABEL_ANSWER_FILE, JSON.stringify(answers));
} else {
  writeFileSync(process.env.MOLABEL_ANSWER_FILE, answer);
}
`;

function sameProject(parts: boolean): Record<string, string> {
  return {
    "molabel.toml": [
      `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
      'cases = "cases.jsonl"',
      'stages = ["a", "b"]',
      "[variants.left]",
      "x = 1",
      "[variants.right]",
      "x = 2",
      "[checks.by-stage]",
      'stage = "*"',
      'type = "command"',
      ...(parts ? ['parts = "lines"'] : []),
      `command = ${JSON.stringify([process.execPath, "{project}/check.mjs"])}`,
    ].join("\n"),
    "cases.jsonl": JSON.stringify({
      id: "c0",
      input: "x",
      ...(parts ? { parts: { lines: [{ id: "p1" }, { id: "p2" }] } } : {}),
    }),
    "agent.mjs": SAME,
    "check.mjs": BY_STAGE,
  };
}

test("a check on several stages answers each stage, even when two stages write the same bytes", async () => {
  for (const parts of [false, true]) {
    await withProject(sameProject(parts), async (directory) => {
      await runCli(["run", "--go"], { cwd: directory });
      const graded = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
      // Two variants, two stages: stage a yes and stage b no on each, per part when on parts.
      const per = parts ? 2 : 1;
      assert.equal(graded.yes, 2 * per, JSON.stringify(graded));
      assert.equal(graded.no, 2 * per, JSON.stringify(graded));
      const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
      const [left] = report.checks[0].variants;
      assert.equal(left.yes, per);
      assert.equal(left.no, per);
    });
  }
});

test("a claim whose check has no planned slot says nothing applies and stores no look", async () => {
  const files = {
    "molabel.toml": config('["r2"]'),
    "cases.jsonl": Array.from({ length: 8 }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: `input ${index}`,
        family: `f${index}`,
        group: `g${index}`,
        stages: ["r1"],
        parts: { lines: [{ id: "a" }] },
      }),
    ).join("\n"),
  };
  await withProject(files, async (directory) => {
    // No import row can name a check with no slot, so the trials come from a run.
    writeFileSync(
      join(directory, "agent.mjs"),
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
for (const stage of JSON.parse(process.env.MOLABEL_STAGES)) writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), "x");
`,
    );
    await runCli(["run", "--go"], { cwd: directory });
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const decision = report.claims.list[0].decision;
    assert.equal(decision.state, "nothing applies", JSON.stringify(decision));
    const store = new Store(join(directory, ".molabel"));
    const looks = store.count("decision");
    store.close();
    assert.equal(looks, 0, "no look is stored");
    assert.match(
      (await runCli(["report"], { cwd: directory })).stdout,
      /the check applies to no planned case/,
    );
  });
});
