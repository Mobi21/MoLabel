import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_OK, runCli } from "./cli.ts";
import { DOCTOR_CACHE_ENV } from "./doctor.ts";
import { inSample } from "./grade.ts";
import { casesText, ECHO_AGENT, KNOWN_TEXT, markerScript, reply } from "./judge.test-data.ts";
import { withProject } from "./project.test-data.ts";
import { DEFAULT_ROUTES } from "./routes/index.ts";
import { wilson } from "./stats.ts";
import { Store } from "./store.ts";

/** The second judge: no on anything marked SWAP, then yes for GOOD and no for BAD. */
const SECOND = {
  replies: [
    { when: "SWAP", text: reply("no") },
    { when: "GOOD", text: reply("yes") },
    { when: "BAD", text: reply("no") },
    { error: "no rule" },
  ],
};

function config(options: { sample?: number; second?: string[]; extra?: string[] } = {}): string {
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    'stages = ["answer"]',
    'people = "none"',
    "[splits]",
    'test = "open"',
    "[variants.only]",
    "n = 0",
    "[routes.judge]",
    'type = "fake"',
    'script = "judge.json"',
    "[routes.judge2]",
    'type = "fake"',
    'script = "judge2.json"',
    "[checks.good]",
    'by = "judge"',
    'stage = "answer"',
    'route = "judge"',
    'question = "Is this output good?"',
    'known = "known.jsonl"',
    'agrees_with = "second"',
    ...(options.sample === undefined ? [] : [`sample = ${options.sample}`]),
    "[checks.second]",
    'by = "judge"',
    'stage = "answer"',
    'route = "judge2"',
    'question = "Is this answer good?"',
    'known = "known.jsonl"',
    ...(options.second ?? []),
    ...(options.extra ?? []),
  ].join("\n");
}

/** Six good outputs, three bad, one that the second judge calls bad, and one neither can judge. */
const INPUTS = [
  ...Array.from({ length: 6 }, (_, index) => `GOOD ${index}`),
  ...Array.from({ length: 3 }, (_, index) => `BAD ${index}`),
  "GOOD SWAP",
  "MAYBE",
];

function files(inputs: readonly string[] = INPUTS, toml = config()): Record<string, string> {
  return {
    "molabel.toml": toml,
    "cases.jsonl": casesText(inputs),
    "agent.mjs": ECHO_AGENT,
    "judge.json": JSON.stringify(markerScript()),
    "judge2.json": JSON.stringify(SECOND),
    "known.jsonl": KNOWN_TEXT,
  };
}

async function graded(directory: string) {
  await runCli(["run", "--go"], { cwd: directory });
  assert.equal((await runCli(["calibrate"], { cwd: directory })).exitCode, EXIT_OK);
  await runCli(["grade"], { cwd: directory });
  return JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
}

test("a second judge's agreement on a fixed set matches the figure worked by hand", async () => {
  await withProject(files(), async (directory) => {
    const report = await graded(directory);
    // By hand: of 11 items, MAYBE is unknown to both, so 10 are compared. The two judges agree
    // on the six GOOD and three BAD; on GOOD SWAP the first says yes and the second no.
    const [pair] = report.secondJudges;
    assert.deepEqual(
      {
        first: pair.first,
        second: pair.second,
        sampled: pair.sampled,
        compared: pair.compared,
        agreed: pair.agreed,
        firstYesSecondNo: pair.firstYesSecondNo,
        firstNoSecondYes: pair.firstNoSecondYes,
        unknown: pair.unknown,
        notApplicable: pair.notApplicable,
        pending: pair.pending,
      },
      {
        first: "good",
        second: "second",
        sampled: 11,
        compared: 10,
        agreed: 9,
        firstYesSecondNo: 1,
        firstNoSecondYes: 0,
        unknown: 1,
        notApplicable: 0,
        pending: 0,
      },
    );
    assert.deepEqual(pair.interval, wilson(9, 10));
    // The second judge's verdicts never reach a check row or a claim.
    assert.deepEqual(
      report.checks.map((check: { name: string }) => check.name),
      ["good"],
    );
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.match(text, /Judge good against second judge second, on 11 sampled items/);
    assert.match(text, /Agree on 9 of 10 items \(90\.0%/);
    // It gates nothing: no blocker is about the second judge or its route.
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.ok(
      status.blockers.every(
        (blocker: { message: string }) => !/second|judge2/.test(blocker.message),
      ),
      JSON.stringify(status.blockers),
    );
  });
});

test("an item is sampled by a hash of its identity, so adding cases never reshuffles the sample", async () => {
  // The rule on its own: the same identity always gives the same answer, and shares nest.
  const ids = Array.from({ length: 2000 }, (_, index) => `item ${index}`);
  const half = ids.filter((id) => inSample(id, 0.5));
  assert.ok(half.length > 900 && half.length < 1100, String(half.length));
  assert.ok(ids.filter((id) => inSample(id, 0.25)).every((id) => inSample(id, 0.5)));
  assert.equal(ids.filter((id) => inSample(id, 0)).length, 0);
  assert.equal(ids.filter((id) => inSample(id, 1)).length, 2000);
  // End to end: the second judge's verdicts after adding cases include every earlier one.
  const many = Array.from({ length: 30 }, (_, index) => `GOOD ${index}`);
  await withProject(files(many, config({ sample: 0.5 })), async (directory) => {
    const first = (await graded(directory)).secondJudges[0];
    assert.ok(first.sampled > 5 && first.sampled < 25, String(first.sampled));
    const before = secondVerdicts(directory);
    writeFileSync(join(directory, "cases.jsonl"), casesText([...many, "GOOD 30", "GOOD 31"]));
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const after = secondVerdicts(directory);
    assert.ok(before.every((key) => after.includes(key)));
    // A rerun asks nothing new.
    const again = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    assert.equal(again.usage.calls, 0);
  });
});

function secondVerdicts(directory: string): string[] {
  const store = new Store(join(directory, ".molabel"));
  try {
    const grader = store
      .list("grader")
      .find((entry) => JSON.stringify(entry.record.identity).includes("judge2.json"))?.key;
    return store
      .list("verdict")
      .filter((entry) => entry.record.grader === grader)
      .map((entry) => entry.key)
      .sort();
  } finally {
    store.close();
  }
}

test("a second judge must pass its own check before it is asked, and that blocks nothing", async () => {
  const unchecked = files();
  unchecked["judge2.json"] = JSON.stringify({ replies: [{ text: reply("yes") }] });
  await withProject(unchecked, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["calibrate"], { cwd: directory });
    const summary = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    assert.equal(
      summary.judges.find((entry: { check: string }) => entry.check === "second").refused,
      true,
    );
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.ok(
      status.blockers.every(
        (blocker: { message: string }) => !/second|judge2/.test(blocker.message),
      ),
      JSON.stringify(status.blockers),
    );
    assert.ok(status.notes.some((note: string) => note.includes("second judge second")));
  });
});

test("a pairing whose items cannot match, or a claim on a second judge, is refused at its line", async () => {
  for (const [toml, expected] of [
    [
      config()
        .replace('stages = ["answer"]', 'stages = ["answer", "notes"]')
        .replace(/(\[checks\.second\][\s\S]*?)stage = "answer"/, '$1stage = "notes"'),
      /checks\.good\.agrees_with: second judge second must read the same stage/,
    ],
    [
      config({ second: ["key = true"] }),
      /second judge second must show the key as checks\.good does/,
    ],
    [config({ sample: 1.5 }), /checks\.good\.sample must be a share from 0 to 1/],
    [
      config().replace('agrees_with = "second"', "sample = 0.5"),
      /checks\.good\.sample needs agrees_with naming a judged check/,
    ],
    [
      config({
        extra: [
          "[variants.other]",
          "n = 1",
          "[claims.second-says]",
          'text = "x"',
          'measure = "second"',
          'left = "only"',
          'right = "other"',
        ],
      }),
      /measure second is a second judge, whose verdicts never count toward a claim/,
    ],
    [config({ second: ['agrees_with = "good"'] }), /second judge second has agrees_with itself/],
  ] as const) {
    await withProject(files(INPUTS, toml), async (directory) => {
      const result = await runCli(["status"], { cwd: directory });
      assert.match(result.stdout, expected);
    });
  }
});

test("agreement reads the report's split alone", async () => {
  const lines = casesText(INPUTS)
    .split("\n")
    .map((line, index) =>
      index < 4 ? JSON.stringify({ ...JSON.parse(line), split: "test" }) : line,
    );
  const project = files();
  project["cases.jsonl"] = lines.join("\n");
  await withProject(project, async (directory) => {
    const practice = (await graded(directory)).secondJudges[0];
    assert.equal(practice.sampled, 7);
    await runCli(["run", "--go", "--split", "test"], { cwd: directory });
    await runCli(["grade", "--split", "test"], { cwd: directory });
    const testSplit = JSON.parse(
      (await runCli(["report", "--json", "--split", "test"], { cwd: directory })).stdout,
    ).secondJudges[0];
    assert.equal(testSplit.sampled, 4);
  });
});

async function reportOf(directory: string) {
  return JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
}

test("adding, editing and removing a second judge preserves the recorded look", async () => {
  const claim = [
    "[variants.other]",
    "n = 1",
    "[claims.holds]",
    'text = "holds"',
    'measure = "good"',
    'left = "only"',
    'right = "other"',
  ];
  const paired = config({ extra: claim });
  const single = paired
    .replace('agrees_with = "second"\n', "")
    .replace(/\[checks.second\][\s\S]*?(?=\[variants.other\])/, "");
  await withProject(files(["GOOD"], single), async (directory) => {
    const original = await graded(directory);
    for (const text of [paired, paired.replace("Is this answer good?", "Is it good?"), single]) {
      writeFileSync(join(directory, "molabel.toml"), text);
      const result = await reportOf(directory);
      assert.equal(result.plan, original.plan);
      assert.equal(result.claims.list[0].decision.finals, 1);
      assert.equal(result.claims.list[0].decision.recorded, true);
    }
  });
});

test("a secondary route limit leaves primary calibration and grading complete", async () => {
  const standard = config();
  const start = standard.indexOf("[checks.good]");
  const next = standard.indexOf("[checks.second]");
  const reordered =
    "concurrency = 1\n" +
    standard.slice(0, start) +
    standard.slice(next) +
    "\n" +
    standard.slice(start, next);
  const project = files(["GOOD"], reordered);
  const limited = JSON.stringify({ replies: [{ limit: "secondary budget" }] });
  project["judge2.json"] = limited;
  await withProject(project, async (directory) => {
    const cli = (...args: string[]) => runCli(args, { cwd: directory });
    await cli("run", "--go");
    const calibration = await cli("calibrate", "--json");
    assert.equal(calibration.exitCode, 0);
    assert.deepEqual(JSON.parse(calibration.stdout).secondJudgeLimits, [
      { check: "second", message: "secondary budget" },
    ]);
    assert.equal(
      JSON.parse(calibration.stdout).judges.find((row: { check: string }) => row.check === "good")
        .result.record.passed,
      true,
    );
    writeFileSync(join(directory, "judge2.json"), JSON.stringify(SECOND));
    await cli("calibrate");
    writeFileSync(join(directory, "judge2.json"), limited);
    const grade = await cli("grade", "--json");
    assert.equal(grade.exitCode, 0);
    assert.equal(JSON.parse(grade.stdout).secondJudgeLimits[0].check, "second");
    assert.equal((await reportOf(directory)).unfinished.ungraded, 0);
    for (const command of ["status", "report"]) {
      assert.match((await cli(command)).stdout, /secondary budget/);
      assert.doesNotMatch((await cli(command, "--split", "test")).stdout, /secondary budget/);
    }

    writeFileSync(join(directory, "judge2.json"), JSON.stringify(SECOND));
    await cli("grade");
    assert.equal((await reportOf(directory)).secondJudges[0].compared, 1);
    for (const command of ["status", "report"])
      assert.doesNotMatch((await cli(command)).stdout, /secondary budget/);
  });
});

test("an imported trial needs only its primary verdict", async () => {
  const project = files(["GOOD"]);
  project["rows.jsonl"] = JSON.stringify({
    case: "c1",
    variant: "only",
    source: "lab",
    repeat: 1,
    stage: "answer",
    check: "good",
    value: "yes",
  });
  await withProject(project, async (directory) => {
    const imported = await runCli(["import", "rows.jsonl"], { cwd: directory });
    assert.equal(imported.exitCode, 0, imported.stderr);
    assert.equal((await reportOf(directory)).secondJudges[0].sampled, 0);
  });
});

test("a second judge has only one primary", async () => {
  const primary = config().slice(
    config().indexOf("[checks.good]"),
    config().indexOf("[checks.second]"),
  );
  const toml = `${config()}\n${primary.replace("[checks.good]", "[checks.third]")}`;
  await withProject(files(["GOOD"], toml), async (directory) => {
    const result = await runCli(["run"], { cwd: directory });
    assert.match(result.stderr, /checks\.third\.agrees_with.*second.*good/);
    assert.ok(result.stderr.includes(`:${toml.trimEnd().split("\n").length}:`));
  });
});

test("agreement visits only current variants and repeats", async () => {
  const original = config();
  const toml = `trials = 2\n${original}\n[variants.other]\nn = 1`;
  const project = files(["GOOD"], toml);
  project["agent.mjs"] =
    'import {writeFileSync} from "node:fs";import {join} from "node:path";writeFileSync(join(process.env.MOLABEL_OUTPUT,"answer"),"GOOD "+process.env.MOLABEL_SETTINGS+process.env.MOLABEL_TRIAL);';
  await withProject(project, async (directory) => {
    assert.equal((await graded(directory)).secondJudges[0].sampled, 4);
    writeFileSync(join(directory, "molabel.toml"), original);
    assert.equal((await reportOf(directory)).secondJudges[0].sampled, 1);
  });
});

test("split and primary question do not reshuffle displayed items", async () => {
  const inputs = Array.from({ length: 32 }, (_, i) => `GOOD ${i}`);
  const toml = config({ sample: 0.5 });
  const project = files(inputs, toml);
  project["cases.jsonl"] +=
    "\n" +
    casesText(inputs)
      .split("\n")
      .map((row, i) => JSON.stringify({ ...JSON.parse(row), id: `test${i}`, split: "test" }))
      .join("\n");
  await withProject(project, async (directory) => {
    await graded(directory);
    const outputs = () => {
      const store = new Store(join(directory, ".molabel"));
      try {
        const check = store.list("check").find((e) => e.record.name === "second")?.key;
        return store
          .list("verdict")
          .filter((e) => e.record.check === check)
          .map((e) => e.record.outputs[0])
          .sort();
      } finally {
        store.close();
      }
    };
    const practice = outputs();
    writeFileSync(
      join(directory, "molabel.toml"),
      toml.replace("Is this output good?", "Good enough?"),
    );
    await runCli(["run", "--go", "--split", "test"], { cwd: directory });
    await runCli(["grade", "--split", "test"], { cwd: directory });
    assert.deepEqual(outputs(), [...practice, ...practice].sort());
  });
});

test("an unpaired project omits the agreement field from JSON", async () => {
  await withProject(
    files(["GOOD"], config().replace('agrees_with = "second"', "")),
    async (directory) => {
      assert.equal("secondJudges" in (await reportOf(directory)), false);
    },
  );
});

test("grade preserves a refused primary's exit code with a secondary limit", async () => {
  const paired = config();
  await withProject(files(["GOOD"], paired), async (directory) => {
    const cli = (...args: string[]) => runCli(args, { cwd: directory });
    await cli("run", "--go");
    await cli("calibrate");
    writeFileSync(
      join(directory, "judge2.json"),
      JSON.stringify({ replies: [{ limit: "secondary only" }] }),
    );
    writeFileSync(
      join(directory, "molabel.toml"),
      paired.replace("Is this output good?", "New primary?"),
    );
    const graded = await cli("grade", "--json");
    const summary = JSON.parse(graded.stdout);
    assert.equal(summary.judges.find((j: { check: string }) => j.check === "good").refused, true);
    assert.equal(summary.secondJudgeLimits[0].message, "secondary only");
    assert.equal(graded.exitCode, 0);
  });
});

test("a final status keeps the primary route checked when a second route is added", async () => {
  const paired = config({
    extra: [
      ...DEFAULT_ROUTES.flatMap((route) => [
        `[routes.${route.name}]`,
        'type = "fake"',
        'script = "judge.json"',
      ]),
      "[variants.other]",
      "n = 1",
      "[claims.good]",
      'text = "good"',
      'measure = "good"',
      'left = "only"',
      'right = "other"',
    ],
  });
  const single = paired
    .replace(/\[routes\.judge2\][^[]*/, "")
    .replace('agrees_with = "second"\n', "")
    .replace(/\[checks\.second\][^[]*/, "");
  const project = files(["GOOD"], single);
  project["judge.json"] = JSON.stringify(markerScript({ text: "ready" }));
  await withProject(project, async (directory) => {
    const env = { ...process.env, [DOCTOR_CACHE_ENV]: join(directory, "cache") };
    assert.equal((await runCli(["doctor"], { cwd: directory, env })).exitCode, 0);
    await graded(directory);
    const current = async () =>
      JSON.parse((await runCli(["status", "--json"], { cwd: directory, env })).stdout);
    assert.equal((await current()).final, true);
    writeFileSync(join(directory, "molabel.toml"), paired);
    const status = await current();
    assert.equal(status.final, true, JSON.stringify(status.blockers));
  });
});
