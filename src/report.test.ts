import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_OK, runCli } from "./cli.ts";
import { CASES_TEXT, withProject } from "./project.test-data.ts";
import type { VerdictValue } from "./records.ts";
import { type Report, rates } from "./report.ts";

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
