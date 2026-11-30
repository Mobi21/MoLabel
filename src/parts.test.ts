import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./cli.ts";
import { parseCases } from "./config.ts";
import { withProject } from "./project.test-data.ts";
import { pairParts } from "./stats.ts";
import { Store } from "./store.ts";
import { LineError } from "./toml.ts";

/**
 * The agent writes, for its variant, a JSON object from part id to the answer the check should
 * give. The check reads that object and answers each part it was given from it, so a test
 * decides every part's verdict. It leaves out an id the object does not name, and crashes on
 * an output marked CRASH. It counts its runs in the project's runs folder.
 */
const AGENT = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const sides = JSON.parse(readFileSync(process.env.MOLABEL_INPUT, "utf8"));
const side = JSON.parse(process.env.MOLABEL_SETTINGS).side;
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), JSON.stringify(sides[side]));
`;
const CHECK = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.argv[2], "ran-" + process.pid), "");
const output = readFileSync(process.env.MOLABEL_OUTPUT_FILE, "utf8");
if (output.includes("CRASH")) process.exit(3);
const said = JSON.parse(output);
const answers = {};
for (const part of JSON.parse(readFileSync(process.env.MOLABEL_PARTS_FILE, "utf8"))) {
  if (part.id in said) answers[part.id] = said[part.id];
}
writeFileSync(process.env.MOLABEL_ANSWER_FILE, JSON.stringify(answers));
`;

interface PartCase {
  readonly ids: readonly string[] | null;
  readonly left: Record<string, string>;
  readonly right: Record<string, string>;
}

function files(cases: readonly PartCase[], extra = ""): Record<string, string> {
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
      'parts = "points"',
      `command = ${JSON.stringify([process.execPath, "{project}/check.mjs", "{project}/runs"])}`,
      "[claims.left-covers-more]",
      'text = "left covers more points"',
      'measure = "points"',
      'left = "left"',
      'right = "right"',
      extra,
    ].join("\n"),
    "cases.jsonl": cases
      .map((entry, index) =>
        JSON.stringify({
          id: `c${index + 1}`,
          input: JSON.stringify({ left: entry.left, right: entry.right }),
          family: `f${index}`,
          group: `g${index}`,
          ...(entry.ids === null
            ? {}
            : { parts: { points: entry.ids.map((id) => ({ id, text: `point ${id}` })) } }),
        }),
      )
      .join("\n"),
    "agent.mjs": AGENT,
    "check.mjs": CHECK,
    "runs/.keep": "",
  };
}

const runs = (directory: string) =>
  readdirSync(join(directory, "runs")).filter((name) => name.startsWith("ran-")).length;

test("parts pair by id and average into each slot, worked by hand", async () => {
  // Left minus right per slot, each slot its own family and group:
  //   c1 p1 p2:        L yes yes; R no yes        L 1, R 0.5                 +0.5
  //   c2 p1 p2 p3:     L yes na no; R yes yes yes  p2 out: L 0.5, R 1          -0.5
  //   c3 p1:           L na; R yes                 every part out: slot out
  //   c4 p1..p4:       L yes yes yes 0.5; R no no yes (p4 omitted: unknown)
  //                    L 3.5/4 = 0.875; R (1 + 0.5 unknown) / 4 = 0.375        +0.5
  //   c5 no points:    the check does not apply: slot out
  //   c6 p1:           L yes; R yes                                            0
  // Four slots compared, 9 parts: the mean is (0.5 - 0.5 + 0.5 + 0) / 4 = 0.125. Counted
  // against "better", right's unknown part is a yes: R 0.5, c4 +0.375, mean 0.09375; against
  // "worse" it is a no: R 0.25, c4 +0.625, mean 0.15625.
  const cases: PartCase[] = [
    { ids: ["p1", "p2"], left: { p1: "yes", p2: "yes" }, right: { p1: "no", p2: "yes" } },
    {
      ids: ["p1", "p2", "p3"],
      left: { p1: "yes", p2: "na", p3: "no" },
      right: { p1: "yes", p2: "yes", p3: "yes" },
    },
    { ids: ["p1"], left: { p1: "na" }, right: { p1: "yes" } },
    {
      ids: ["p1", "p2", "p3", "p4"],
      left: { p1: "yes", p2: "yes", p3: "yes", p4: "0.5" },
      right: { p1: "no", p2: "no", p3: "yes" },
    },
    { ids: null, left: {}, right: {} },
    { ids: ["p1"], left: { p1: "yes" }, right: { p1: "yes" } },
  ];
  await withProject(files(cases), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const before = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(
      before.blockers[0].message,
      "10 slots have trials but no verdict, with 22 parts to grade.",
    );
    const graded = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    // 11 parts on each of two variants, from 10 outputs: one process per output, never one per
    // part, and fewer, since outputs and parts that are the same share verdicts as whole-output
    // checks do (c6 on both variants, and c3's right side, match). 8 processes.
    assert.equal(graded.graded, 22);
    assert.equal(runs(directory), 8);
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const decision = report.claims.list[0].decision;
    assert.equal(decision.state, "decided");
    assert.deepEqual(
      [decision.expected, decision.paired, decision.leftOut, decision.parts],
      [4, 4, 2, 9],
    );
    assert.ok(
      Math.abs(decision.interval.estimate - 0.125) < 1e-12,
      String(decision.interval.estimate),
    );
    assert.ok(Math.abs(decision.againstBetter.estimate - 0.09375) < 1e-12);
    assert.ok(Math.abs(decision.againstWorse.estimate - 0.15625) < 1e-12);
    // Rows count parts only: 11 parts per variant. Left answered 2 of them na, so 9 count;
    // right has one unknown. c5, with no parts list, is a slot without parts, counted apart.
    const [left, right] = report.checks[0].variants;
    assert.deepEqual(
      [left.slots, left.graded, left.notApplicable, left.unknown, left.slotsLeftOut],
      [9, 9, 2, 0, 1],
    );
    assert.deepEqual(
      [right.slots, right.graded, right.notApplicable, right.unknown, right.slotsLeftOut],
      [11, 11, undefined, 1, 1],
    );
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.match(
      text,
      /Check points, on stage answer, by part of points: every count in its rows is of parts, not slots/,
    );
    assert.match(text, /9 parts compared/);
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(status.final, true);
  });
});

test("pairing by id leaves a part on one side only out of both", () => {
  const yes = { yes: 1, no: 0, unknown: 0 };
  const no = { yes: 0, no: 1, unknown: 0 };
  const paired = pairParts(
    new Map([
      ["a", yes],
      ["b", yes],
      ["only-left", no],
    ]),
    new Map([
      ["b", no],
      ["a", yes],
      ["only-right", yes],
    ]),
  );
  assert.deepEqual(paired, {
    left: { yes: 1, no: 0, unknown: 0 },
    right: { yes: 0.5, no: 0.5, unknown: 0 },
    parts: 2,
  });
  assert.equal(pairParts(new Map([["x", yes]]), new Map([["y", yes]])), null);
});

test("editing one part's data regrades that part alone, and reruns no trial", async () => {
  const cases: PartCase[] = [
    { ids: ["p1", "p2"], left: { p1: "yes", p2: "yes" }, right: { p1: "no", p2: "yes" } },
    { ids: ["p1"], left: { p1: "yes" }, right: { p1: "no" } },
  ];
  const project = files(cases);
  await withProject(project, async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const lines = (project["cases.jsonl"] as string).split("\n");
    const first = JSON.parse(lines[0] as string);
    first.parts.points[1].text = "point p2, reworded";
    writeFileSync(join(directory, "cases.jsonl"), [JSON.stringify(first), lines[1]].join("\n"));
    assert.match((await runCli(["run"], { cwd: directory })).stdout, /0 to run/);
    const regraded = JSON.parse((await runCli(["grade", "--json"], { cwd: directory })).stdout);
    // Part p2 of case c1, on each variant's output: two verdicts, and nothing else.
    assert.equal(regraded.graded, 2);
    assert.equal(regraded.alreadyStored, 4);
  });
});

test("a command that leaves out an id makes that part unknown; a crash makes every part unknown", async () => {
  const cases: PartCase[] = [
    { ids: ["p1", "p2"], left: { p1: "yes" }, right: { CRASH: "x", p1: "yes" } },
    { ids: ["p1"], left: { p1: "maybe" }, right: { p1: "1.5" } },
  ];
  await withProject(files(cases), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["grade"], { cwd: directory });
    const store = new Store(join(directory, ".molabel"));
    try {
      const reasons = store
        .list("verdict")
        .map((entry) => entry.record)
        .filter((record) => record.value.type === "unknown")
        .map(
          (record) =>
            `${record.part} ${record.value.type === "unknown" ? record.value.reason : ""}`,
        )
        .sort();
      assert.deepEqual(reasons, [
        "p1 the check command exited with code 3",
        'p1 the check command wrote "maybe" to its answer file, where yes, no, na or a number from 0 to 1 was expected',
        "p1 the check command wrote the score 1.5, which is above 1",
        "p2 the check command exited with code 3",
        "p2 the check command gave no answer for part p2",
      ]);
    } finally {
      store.close();
    }
  });
});

test("a judge on parts sees each part in its own block, and a part the reply leaves out is unknown", async () => {
  const reply = (items: number) =>
    JSON.stringify({
      verdicts: Array.from({ length: items }, (_, index) => ({
        item: index + 1,
        answer: "yes",
        reason: "ok",
      })),
    });
  const cases: PartCase[] = [
    { ids: ["p1", "p2", "p3"], left: { p1: "yes" }, right: { p1: "yes" } },
  ];
  const project = files(cases, "");
  project["molabel.toml"] = (project["molabel.toml"] as string).replace(
    `[checks.points]\nstage = "answer"\ntype = "command"\nparts = "points"\ncommand = ${JSON.stringify([process.execPath, "{project}/check.mjs", "{project}/runs"])}`,
    '[routes.judge]\ntype = "fake"\nscript = "judge.json"\n[checks.points]\nby = "judge"\nstage = "answer"\nroute = "judge"\nparts = "points"\nbatch = 3\nquestion = "Does the answer cover the part?"\nknown = "known.jsonl"',
  );
  // Calibration asks about known items three at a time too, all yes or all no; the trial's
  // batch of three parts gets a reply that covers only two.
  const all = (answer: string) =>
    JSON.stringify({ verdicts: [1, 2, 3].map((item) => ({ item, answer, reason: answer })) });
  project["judge.json"] = JSON.stringify({
    replies: [
      { when: "KNOWN-YES", text: all("yes") },
      { when: "KNOWN-NO", text: all("no") },
      { when: "There are 3 items", text: reply(2) },
    ],
  });
  project["known.jsonl"] = [
    ...Array.from({ length: 6 }, (_, index) => ({
      output: `KNOWN-YES ${index}`,
      answer: "yes",
      part: { id: "k", text: "a point" },
    })),
    ...Array.from({ length: 6 }, (_, index) => ({
      output: `KNOWN-NO ${index}`,
      answer: "no",
      part: { id: "k", text: "a point" },
    })),
  ]
    .map((item) => JSON.stringify(item))
    .join("\n");
  await withProject(project, async (directory) => {
    assert.equal((await runCli(["calibrate"], { cwd: directory })).exitCode, 0);
    await runCli(["run", "--go"], { cwd: directory });
    const prompts: string[] = [];
    const { fakeRoute } = await import("./routes/fake.ts");
    const routes = (settings: import("./routes/types.ts").RouteSettings) => {
      const route = fakeRoute(settings);
      return {
        ...route,
        ask: (prompt: string, options: import("./routes/types.ts").AskOptions) => {
          prompts.push(prompt);
          return route.ask(prompt, options);
        },
      };
    };
    const graded = JSON.parse(
      (await runCli(["grade", "--json"], { cwd: directory, routes })).stdout,
    );
    // Both variants wrote the same output, so its three parts are asked once, in one call.
    assert.equal(prompts.length, 1);
    assert.equal((prompts[0]?.match(/^BEGIN PART [0-9a-f]{16}$/gm) ?? []).length, 3);
    assert.match(prompts[0] ?? "", /"id":"p2"/);
    assert.deepEqual([graded.yes, graded.unknown], [4, 2]);
  });
});

test("parts are refused on checks that read whole outputs, and bad parts lists name the line", async () => {
  const bad: [string, RegExp][] = [
    [
      '[checks.whole]\nstage = "answer"\ntype = "equals"\nvalue = "x"\nparts = "points"',
      /parts is for command checks and judged checks; an equals, contains or json check reads whole outputs/,
    ],
    [
      '[checks.whole]\nby = "person"\nstage = "answer"\nquestion = "ok?"\nparts = "points"',
      /parts is for command checks and judged checks, not checks answered by a person/,
    ],
  ];
  for (const [extra, expected] of bad) {
    await withProject(files([{ ids: ["p1"], left: {}, right: {} }], extra), async (directory) => {
      const result = await runCli(["run"], { cwd: directory });
      assert.match(result.stderr, expected);
      assert.match(result.stderr, /molabel\.toml:\d+/);
    });
  }
  const lines: [unknown, RegExp][] = [
    [[{ id: "a" }], /parts must be an object from a list name to a list of parts/],
    [{ points: { id: "a" } }, /parts\.points must be a list of parts/],
    [
      { points: [{ text: "no id" }] },
      /each part in parts\.points must be an object with a non-empty string id/,
    ],
    [{ points: [{ id: "a" }, { id: "a" }] }, /parts\.points has the id a twice/],
  ];
  for (const [parts, expected] of lines) {
    assert.throws(
      () =>
        parseCases(JSON.stringify({ id: "c", input: "x", parts }), "cases.jsonl", new Set(), [
          "answer",
        ]),
      (error: unknown) =>
        error instanceof LineError &&
        /cases\.jsonl:1:/.test(error.message) &&
        expected.test(error.message),
    );
  }
});
