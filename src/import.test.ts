import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_CONFIG, EXIT_OK, EXIT_REGRESSION, runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { gradedTrials, wantedVerdicts } from "./grade.ts";
import type { ImportRow } from "./import.ts";
import { discardedTrials } from "./plan.ts";
import { withProject } from "./project.test-data.ts";
import type { VerdictValue } from "./records.ts";
import { Store } from "./store.ts";

const FIXTURE = new URL("../fixtures/toy-agent", import.meta.url);

async function withToy<T>(use: (a: string, b: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "molabel-import-"));
  try {
    const a = join(root, "a");
    const b = join(root, "b");
    cpSync(FIXTURE, a, { recursive: true });
    cpSync(FIXTURE, b, { recursive: true });
    return await use(a, b);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function importValue(value: VerdictValue): { value: ImportRow["value"]; reason?: string } {
  switch (value.type) {
    case "score":
      return { value: value.score };
    case "unknown":
      return { value: "unknown", reason: value.reason };
    case "yes":
    case "no":
    case "na":
      return { value: value.type };
    default:
      throw new Error(`cannot import ${value.type}`);
  }
}

/** Every graded verdict of a project's trials, as import rows. */
function exportRows(directory: string, source: string): ImportRow[] {
  const config = loadConfig(directory);
  const store = new Store(join(directory, ".molabel"));
  try {
    const rows: ImportRow[] = [];
    const graded = gradedTrials(config, store.list("trial"), discardedTrials(store));
    for (const { trial, case: testCase, variant } of graded) {
      for (const check of config.checks) {
        for (const wanted of wantedVerdicts(check, trial, testCase)) {
          const verdict = store.get("verdict", wanted.key);
          assert.ok(verdict !== undefined, "every verdict is graded");
          rows.push({
            source,
            case: testCase.record.id,
            variant,
            repeat: trial.record.n,
            stage: check.stage,
            check: check.name,
            ...(wanted.part === null ? {} : { part: wanted.part.id }),
            ...importValue(verdict.record.value),
          });
        }
      }
    }
    return rows;
  } finally {
    store.close();
  }
}

const lines = (rows: readonly object[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

const claimsOf = async (directory: string) => {
  const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
  return report.claims.list.map((claim: { name: string; decision: object }) => ({
    name: claim.name,
    decision: claim.decision,
  }));
};
const claimLines = async (directory: string) =>
  (await runCli(["report"], { cwd: directory })).stdout
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("  carry-matters") ||
        line.startsWith("  sloppy-holds-up") ||
        line.includes(" minus "),
    );

const recordCount = (directory: string) => {
  const store = new Store(join(directory, ".molabel"));
  try {
    return store.all().length;
  } finally {
    store.close();
  }
};

test("verdicts exported from a run and imported into an empty store decide the same", async () => {
  await withToy(async (ran, imported) => {
    await runCli(["run", "--go"], { cwd: ran });
    await runCli(["grade"], { cwd: ran });
    const rows = exportRows(ran, "toy-run");
    assert.equal(rows.length, 100);
    writeFileSync(join(imported, "verdicts.jsonl"), lines(rows));
    const result = await runCli(["import", "verdicts.jsonl", "--json"], { cwd: imported });
    assert.equal(result.exitCode, EXIT_OK, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      rows: 100,
      stored: { trials: 100, verdicts: 100 },
      sources: [{ source: "toy-run", trials: 100 }],
    });
    assert.deepEqual(await claimsOf(imported), await claimsOf(ran));
    assert.deepEqual(await claimLines(imported), await claimLines(ran));
    const text = (await runCli(["report"], { cwd: imported })).stdout;
    assert.match(
      text,
      /Imported: 50 trials of careful from toy-run, graded there; MoLabel ran none of them\./,
    );
    assert.doesNotMatch(text, /not saved|No run has started/);

    // The same file again stores nothing.
    const before = recordCount(imported);
    const again = await runCli(["import", "verdicts.jsonl", "--json"], { cwd: imported });
    assert.equal(again.exitCode, EXIT_OK, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout).stored, { trials: 0, verdicts: 0 });
    assert.equal(recordCount(imported), before);
    assert.match(
      (await runCli(["import", "verdicts.jsonl"], { cwd: imported })).stdout,
      /nothing new to store/,
    );

    // run --go treats imported trials as done and neither reruns nor overwrites them.
    const go = JSON.parse((await runCli(["run", "--go", "--json"], { cwd: imported })).stdout);
    assert.equal(go.ran.ran, 0);
    assert.deepEqual(await claimsOf(imported), await claimsOf(ran));

    // Status and gate read the import-only store as their own.
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: imported })).stdout);
    assert.equal(status.final, true, JSON.stringify(status.blockers));
    assert.ok(status.notes.some((note: string) => note.includes("imported from toy-run")));
    const gate = await runCli(["gate", "--strict"], { cwd: imported });
    assert.equal(gate.exitCode, EXIT_REGRESSION, gate.stdout);
  });
});

test("a row that disagrees with an earlier import, or with the file, is refused and stores nothing", async () => {
  await withToy(async (ran, imported) => {
    await runCli(["run", "--go"], { cwd: ran });
    await runCli(["grade"], { cwd: ran });
    const rows = exportRows(ran, "toy-run");
    writeFileSync(join(imported, "verdicts.jsonl"), lines(rows));
    await runCli(["import", "verdicts.jsonl"], { cwd: imported });
    const before = recordCount(imported);
    const flipped = rows.map((row, index) =>
      index === 4 ? { ...row, value: row.value === "yes" ? "no" : "yes" } : row,
    );
    writeFileSync(join(imported, "changed.jsonl"), lines(flipped));
    const refused = await runCli(["import", "changed.jsonl"], { cwd: imported });
    assert.equal(refused.exitCode, EXIT_CONFIG);
    assert.match(
      refused.stderr,
      new RegExp(
        `changed\\.jsonl:5: disagrees with the verdict an earlier import stored for ${rows[4]?.variant} on case ${rows[4]?.case}, repeat 1, check correct`,
      ),
    );
    assert.equal(recordCount(imported), before);
    // Two rows of one file that disagree.
    writeFileSync(join(imported, "twice.jsonl"), lines([...rows, flipped[4] as ImportRow]));
    const twice = await runCli(["import", "twice.jsonl"], { cwd: imported });
    assert.match(
      twice.stderr,
      new RegExp(`twice\\.jsonl:${rows.length + 1}: disagrees with line 5`),
    );
  });
});

test("a slot is filled by run or by import, never both", async () => {
  await withToy(async (ran) => {
    await runCli(["run", "--go"], { cwd: ran });
    await runCli(["grade"], { cwd: ran });
    writeFileSync(join(ran, "verdicts.jsonl"), lines(exportRows(ran, "elsewhere")));
    const refused = await runCli(["import", "verdicts.jsonl"], { cwd: ran });
    assert.equal(refused.exitCode, EXIT_CONFIG);
    assert.match(
      refused.stderr,
      /verdicts\.jsonl:1: names \w+ on case c\d+, repeat 1, which has a trial MoLabel ran/,
    );
  });
});

test("a row naming anything the config lacks is refused with its line, and nothing is stored", async () => {
  await withToy(async (_ran, imported) => {
    const good = {
      source: "s",
      case: "c01",
      variant: "careful",
      repeat: 1,
      stage: "answer",
      check: "correct",
      value: "yes",
    };
    const second = { ...good, case: "c02" };
    for (const [change, expected] of [
      [{ case: "c99" }, /:2: names case c99, which the cases file does not have/],
      [{ variant: "bold" }, /:2: names variant bold, which molabel\.toml does not have/],
      [{ check: "fast" }, /:2: names check fast, which molabel\.toml does not have/],
      [{ stage: "plan" }, /:2: names stage plan, which case c02 does not have/],
      [
        { stage: "usage" },
        /:2: names check correct on stage usage, but the check reads stage answer/,
      ],
      [{ repeat: 2 }, /:2: needs "repeat" as a whole number from 1 to 1/],
      [{ part: "p1" }, /:2: has a "part", and check correct grades whole outputs/],
      [{ value: 2 }, /:2: needs "value" as "yes", "no", "unknown", "na" or a number from 0 to 1/],
      [{ colour: "red" }, /:2: has a field "colour"/],
    ] as const) {
      writeFileSync(join(imported, "bad.jsonl"), lines([good, { ...second, ...change }]));
      const result = await runCli(["import", "bad.jsonl"], { cwd: imported });
      assert.equal(result.exitCode, EXIT_CONFIG, JSON.stringify(change));
      assert.match(result.stderr, expected);
    }
    const store = new Store(join(imported, ".molabel"));
    assert.equal(store.all().length, 0);
    store.close();
  });
});

const AGENT = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "x");
`;

/** Eight cases, each its own family and group, with parts p1 and p2, and one check of each kind. */
function partsProject(): Record<string, string> {
  return {
    "molabel.toml": [
      `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "[variants.agent]",
      "x = 1",
      "[variants.plain]",
      "x = 2",
      "[routes.judge]",
      'type = "fake"',
      'script = "judge.json"',
      "[checks.points]",
      'by = "judge"',
      'stage = "answer"',
      'route = "judge"',
      'parts = "points"',
      'question = "Does it cover the point?"',
      'known = "known.jsonl"',
      "[checks.quality]",
      'stage = "answer"',
      'type = "command"',
      `command = ${JSON.stringify([process.execPath, "{project}/never.mjs"])}`,
      "[claims.agent-covers-more]",
      'text = "agent covers more points"',
      'measure = "points"',
      'left = "agent"',
      'right = "plain"',
      "[claims.agent-scores-higher]",
      'text = "agent scores higher"',
      'measure = "quality"',
      'left = "agent"',
      'right = "plain"',
    ].join("\n"),
    "cases.jsonl": Array.from({ length: 8 }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: `input ${index}`,
        family: `f${index}`,
        group: `g${index}`,
        parts: { points: [{ id: "p1" }, { id: "p2" }, { id: "p3" }] },
      }),
    ).join("\n"),
    "agent.mjs": AGENT,
    "judge.json": JSON.stringify({ replies: [{ error: "never asked" }] }),
    "known.jsonl": '{"output": "x", "answer": "yes", "part": {"id": "k"}}\n',
  };
}

test("an import-only store with parts, scores and na reaches final claims with no judge check", async () => {
  await withProject(partsProject(), async (directory) => {
    const rows: object[] = [];
    for (let index = 0; index < 8; index += 1) {
      const slot = { source: "lab", case: `c${index}`, repeat: 1, stage: "answer" };
      for (const variant of ["agent", "plain"]) {
        const agent = variant === "agent";
        // agent: p1 yes, p2 yes, p3 na. plain: p1 no, p2 unknown, p3 na.
        rows.push(
          { ...slot, variant, check: "points", part: "p1", value: agent ? "yes" : "no" },
          {
            ...slot,
            variant,
            check: "points",
            part: "p2",
            value: agent ? "yes" : "unknown",
            ...(agent ? {} : { reason: "judge gave no answer" }),
          },
          { ...slot, variant, check: "points", part: "p3", value: "na" },
          { ...slot, variant, check: "quality", value: agent ? 0.75 : 0.25, reason: "scored" },
        );
      }
    }
    // A part the case does not have, a missing part, and a trial missing a check.
    for (const [bad, expected] of [
      [
        [{ ...(rows[0] as object), part: "p9" }],
        /:1: names part p9, which case c0 does not have in points/,
      ],
      [
        [{ ...(rows[0] as object), part: undefined }],
        /:1: needs "part", since check points grades parts of points/,
      ],
      [rows.slice(0, 3), /:1: starts agent on case c0, repeat 1, but no row gives check quality/],
    ] as const) {
      writeFileSync(join(directory, "bad.jsonl"), lines(bad as object[]));
      const refused = await runCli(["import", "bad.jsonl"], { cwd: directory });
      assert.equal(refused.exitCode, EXIT_CONFIG);
      assert.match(refused.stderr, expected);
    }
    writeFileSync(join(directory, "rows.jsonl"), lines(rows));
    const result = await runCli(["import", "rows.jsonl"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_OK, result.stderr);
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const [points, quality] = report.claims.list.map(
      (claim: { decision: Record<string, unknown> }) => claim.decision,
    );
    assert.equal(points.result, "better");
    assert.equal(points.parts, 16);
    assert.equal(quality.result, "better");
    assert.ok(Math.abs(quality.interval.estimate - 0.5) < 1e-9, JSON.stringify(quality.interval));
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, true, JSON.stringify(status.blockers));
    const gate = await runCli(["gate", "--strict"], { cwd: directory });
    assert.equal(gate.exitCode, EXIT_OK, gate.stdout);
    // Grade asks nothing of an imported trial.
    const graded = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    assert.equal(JSON.stringify(graded).includes("never asked"), false);
  });
});

/** Eight cases, each its own family and group, on two variants, with the checks `extra` adds. */
function smallProject(options: {
  readonly checks: readonly string[];
  readonly trials?: number;
  readonly stages?: string;
  readonly run?: string;
  readonly cases?: (index: number) => object;
}): Record<string, string> {
  return {
    "molabel.toml": smallConfig(options),
    "cases.jsonl": Array.from({ length: 8 }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: `input ${index}`,
        family: `f${index}`,
        group: `g${index}`,
        ...(options.cases?.(index) ?? {}),
      }),
    ).join("\n"),
    "agent.mjs": `import { writeFileSync } from "node:fs";
import { join } from "node:path";
for (const stage of JSON.parse(process.env.MOLABEL_STAGES)) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), "x");
}
`,
    "judge.json": JSON.stringify({ replies: [{ text: "{}" }] }),
    "known.jsonl": '{"output": "x", "answer": "yes"}\n',
  };
}

function smallConfig(options: Parameters<typeof smallProject>[0]): string {
  return [
    `run = ${options.run ?? JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    `stages = ${options.stages ?? '["answer"]'}`,
    `trials = ${options.trials ?? 1}`,
    "[variants.agent]",
    "x = 1",
    "[variants.plain]",
    "x = 2",
    "[routes.judge]",
    'type = "fake"',
    'script = "judge.json"',
    ...options.checks,
  ].join("\n");
}

const COMMAND = (name: string, stage = "answer") => [
  `[checks.${name}]`,
  `stage = "${stage}"`,
  'type = "command"',
  `command = ${JSON.stringify([process.execPath, "{project}/never.mjs"])}`,
];

function rowsFor(checks: readonly { name: string; stage?: string }[], repeat = 1, cases = 8) {
  const rows: object[] = [];
  for (let index = 0; index < cases; index += 1) {
    for (const variant of ["agent", "plain"]) {
      for (const check of checks) {
        rows.push({
          source: "lab",
          case: `c${index}`,
          variant,
          repeat,
          stage: check.stage ?? "answer",
          check: check.name,
          value: variant === "agent" ? "yes" : "no",
        });
      }
    }
  }
  return rows;
}

test("a case whose input changed is a new trial that reads no verdict imported for the old one", async () => {
  const files = smallProject({ checks: [...COMMAND("first"), ...COMMAND("second")] });
  await withProject(files, async (directory) => {
    writeFileSync(
      join(directory, "both.jsonl"),
      lines(rowsFor([{ name: "first" }, { name: "second" }])),
    );
    assert.equal((await runCli(["import", "both.jsonl"], { cwd: directory })).exitCode, EXIT_OK);
    const changed = (files["cases.jsonl"] as string).replaceAll('"input ', '"changed input ');
    writeFileSync(join(directory, "cases.jsonl"), changed);
    const before = recordCount(directory);
    writeFileSync(join(directory, "second.jsonl"), lines(rowsFor([{ name: "second" }])));
    const result = await runCli(["import", "second.jsonl"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_CONFIG, result.stdout);
    assert.match(
      result.stderr,
      /:1: starts agent on case c0, repeat 1, but no row gives check first/,
    );
    assert.equal(recordCount(directory), before);
  });
});

test("a judge is exempt only for current slots an import covers", async () => {
  const judged = [
    "[checks.judged]",
    'by = "judge"',
    'stage = "answer"',
    'route = "judge"',
    'question = "Is it good?"',
    'known = "known.jsonl"',
  ];
  const files = smallProject({ checks: judged, trials: 2 });
  await withProject(files, async (directory) => {
    writeFileSync(join(directory, "rows.jsonl"), lines(rowsFor([{ name: "judged" }], 2)));
    assert.equal((await runCli(["import", "rows.jsonl"], { cwd: directory })).exitCode, EXIT_OK);
    writeFileSync(join(directory, "molabel.toml"), smallConfig({ checks: judged, trials: 1 }));
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const store = new Store(join(directory, ".molabel"));
    const calls = store.count("usage");
    store.close();
    assert.equal(calls, 0, "the unchecked judge was asked");
    const status = (await runCli(["status"], { cwd: directory })).stdout;
    assert.match(status, /The judge of check judged has not passed its check yet/);
  });
});

test("a trial run under other evaluation settings does not stop the same file importing again", async () => {
  const files = smallProject({ checks: COMMAND("first") });
  await withProject(files, async (directory) => {
    writeFileSync(join(directory, "rows.jsonl"), lines(rowsFor([{ name: "first" }])));
    assert.equal((await runCli(["import", "rows.jsonl"], { cwd: directory })).exitCode, EXIT_OK);
    const other = JSON.stringify([process.execPath, "{project}/agent.mjs", "other"]);
    writeFileSync(
      join(directory, "molabel.toml"),
      smallConfig({ checks: COMMAND("first"), run: other }),
    );
    await runCli(["run", "--go"], { cwd: directory });
    writeFileSync(join(directory, "molabel.toml"), files["molabel.toml"] as string);
    const again = await runCli(["import", "rows.jsonl", "--json"], { cwd: directory });
    assert.equal(again.exitCode, EXIT_OK, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout).stored, { trials: 0, verdicts: 0 });
  });
});

test("an import needs rows only for checks that apply to the case", async () => {
  const files = smallProject({
    checks: [...COMMAND("first"), ...COMMAND("spend", "usage")],
    stages: '["answer", "usage"]',
    cases: (index) => (index === 0 ? { stages: ["answer"] } : {}),
  });
  await withProject(files, async (directory) => {
    const rows = rowsFor([{ name: "first" }, { name: "spend", stage: "usage" }]).filter(
      (row) =>
        !((row as { case: string }).case === "c0" && (row as { check: string }).check === "spend"),
    );
    writeFileSync(join(directory, "rows.jsonl"), lines(rows));
    const result = await runCli(["import", "rows.jsonl"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_OK, result.stderr);
  });
});

test("an import is refused for a slot a person check needs, since a person has nothing to look at", async () => {
  const person = ["[checks.fine]", 'by = "person"', 'stage = "answer"', 'question = "Is it fine?"'];
  const files = smallProject({ checks: [...COMMAND("first"), ...person] });
  await withProject(files, async (directory) => {
    writeFileSync(join(directory, "rows.jsonl"), lines(rowsFor([{ name: "first" }])));
    const result = await runCli(["import", "rows.jsonl"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_CONFIG, result.stdout);
    assert.match(
      result.stderr,
      /:1: starts agent on case c0, repeat 1, which person check fine needs a person to answer/,
    );
    assert.equal(recordCount(directory), 0);
  });
});

test("an imported held-out trial of an old evaluation does not make a judge needed", async () => {
  const judged = [
    "[checks.judged]",
    'by = "judge"',
    'stage = "answer"',
    'route = "judge"',
    'question = "Is it good?"',
    'known = "known.jsonl"',
  ];
  const files = smallProject({
    checks: judged,
    cases: (index) => (index === 7 ? { heldOut: true } : {}),
  });
  await withProject(files, async (directory) => {
    const all = rowsFor([{ name: "judged" }]);
    writeFileSync(join(directory, "old.jsonl"), lines(all));
    assert.equal((await runCli(["import", "old.jsonl"], { cwd: directory })).exitCode, EXIT_OK);
    const other = JSON.stringify([process.execPath, "{project}/agent.mjs", "other"]);
    writeFileSync(join(directory, "molabel.toml"), smallConfig({ checks: judged, run: other }));
    const ordinary = all.filter((row) => (row as { case: string }).case !== "c7");
    writeFileSync(join(directory, "new.jsonl"), lines(ordinary));
    const again = await runCli(["import", "new.jsonl"], { cwd: directory });
    assert.equal(again.exitCode, EXIT_OK, again.stderr);
    const status = (await runCli(["status"], { cwd: directory })).stdout;
    assert.doesNotMatch(status, /has not passed its check/);
  });
});

test("a pick check needs nothing of a variant it does not show", async () => {
  const pick = [
    "[checks.better]",
    'by = "person"',
    'stage = "answer"',
    'question = "Which is better?"',
    'answer = "pick"',
    'variants = ["agent", "plain"]',
  ];
  const files = smallProject({ checks: [...COMMAND("first"), ...pick] });
  files["molabel.toml"] = `${files["molabel.toml"]}\n`.replace(
    "[routes.judge]",
    "[variants.third]\nx = 3\n[routes.judge]",
  );
  await withProject(files, async (directory) => {
    const rows = Array.from({ length: 8 }, (_, index) => ({
      source: "lab",
      case: `c${index}`,
      variant: "third",
      repeat: 1,
      stage: "answer",
      check: "first",
      value: "yes",
    }));
    writeFileSync(join(directory, "rows.jsonl"), lines(rows));
    const result = await runCli(["import", "rows.jsonl"], { cwd: directory });
    assert.equal(result.exitCode, EXIT_OK, result.stderr);
  });
});
