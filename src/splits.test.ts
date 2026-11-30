import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_OK, runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { withProject } from "./project.test-data.ts";
import { Store } from "./store.ts";

/**
 * An agent that writes, as its answer, everything it can see: its arguments, its whole
 * environment, its working folder's listing and the text of the input file it was given.
 */
const SPY = `import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const listing = readdirSync(process.cwd(), { recursive: true }).map(String);
const seen = {
  argv: process.argv,
  env: process.env,
  listing,
  input: readFileSync(process.env.MOLABEL_INPUT, "utf8"),
};
for (const stage of JSON.parse(process.env.MOLABEL_STAGES)) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, stage), JSON.stringify(seen));
}
`;

function config(extra: readonly string[] = []): string {
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    'keys = "keys.jsonl"',
    'stages = ["answer"]',
    "[splits]",
    'test = "open"',
    'exam = "sealed"',
    "[variants.left]",
    'side = "left"',
    "[variants.right]",
    'side = "right"',
    "[checks.has-input]",
    'stage = "answer"',
    'type = "contains"',
    'value = "INPUT"',
    "[claims.left-holds]",
    'text = "left holds up"',
    'measure = "has-input"',
    'left = "left"',
    'right = "right"',
    ...extra,
  ].join("\n");
}

/** Eight cases of each split, each its own family and group, with markers no run should see. */
function files(): Record<string, string> {
  const cases: string[] = [];
  const keys: string[] = [];
  const out: Record<string, string> = { "molabel.toml": config(), "agent.mjs": SPY };
  for (const split of ["practice", "test", "exam"]) {
    for (let index = 0; index < 8; index += 1) {
      const id = `${split}-${index}`;
      cases.push(
        JSON.stringify({
          id,
          input: `INPUT-OF-${id}`,
          family: `${id}-f`,
          group: `${id}-g`,
          ...(split === "practice" ? {} : { split }),
          parts: { points: [{ id: "p", text: `PART-SECRET-${id}` }] },
          context: `ctx/${id}.txt`,
        }),
      );
      keys.push(JSON.stringify({ id, key: `KEY-SECRET-${id}` }));
      out[`ctx/${id}.txt`] = `CONTEXT-SECRET-${id}`;
    }
  }
  out["cases.jsonl"] = cases.join("\n");
  out["keys.jsonl"] = keys.join("\n");
  return out;
}

const outputs = (directory: string): string[] => {
  const store = new Store(join(directory, ".molabel"));
  try {
    return store
      .list("output")
      .map((entry) => store.readContent(entry.record.content)?.toString("utf8") ?? "");
  } finally {
    store.close();
  }
};

test("a case's split is read, a sealed split is declared, and keys may live in their own file", async () => {
  await withProject(files(), (directory) => {
    const practice = loadConfig(directory);
    assert.equal(practice.split, "practice");
    assert.deepEqual(
      practice.cases.map((entry) => entry.record.id),
      Array.from({ length: 8 }, (_, index) => `practice-${index}`),
    );
    assert.equal(practice.cases[0]?.expected, "KEY-SECRET-practice-0");
    const exam = loadConfig(directory, "exam");
    assert.equal(exam.splits.get("exam"), "sealed");
    assert.equal(exam.cases.length, 8);
    assert.ok(exam.cases.every((entry) => entry.record.split === "exam"));
    // Every split's cases are in the evaluation settings, so trials of all splits compare.
    assert.equal(practice.evaluation.cases.length, 24);
  });
});

test("bad splits, a held-out field and a key given twice are refused at their line", async () => {
  for (const [change, expected] of [
    [
      (all: Record<string, string>) => ({
        ...all,
        "cases.jsonl": `${all["cases.jsonl"]}\n${JSON.stringify({ id: "x", input: "x", split: "secret" })}`,
      }),
      /cases\.jsonl:25: split secret is not declared in \[splits\]/,
    ],
    [
      (all: Record<string, string>) => ({
        ...all,
        "cases.jsonl": `${all["cases.jsonl"]}\n${JSON.stringify({ id: "x", input: "x", heldOut: true })}`,
      }),
      /cases\.jsonl:25: unknown field heldOut/,
    ],
    [
      (all: Record<string, string>) => ({
        ...all,
        "cases.jsonl": `${all["cases.jsonl"]}\n${JSON.stringify({ id: "x", input: "x", key: "k" })}`,
        "keys.jsonl": `${all["keys.jsonl"]}\n${JSON.stringify({ id: "x", key: "k2" })}`,
      }),
      /keys\.jsonl:25: case x has a key in cases\.jsonl too/,
    ],
    [
      (all: Record<string, string>) => ({
        ...all,
        "molabel.toml": (all["molabel.toml"] as string).replace(
          'exam = "sealed"',
          'exam = "hidden"',
        ),
      }),
      /splits\.exam must be "open" or "sealed"/,
    ],
  ] as const) {
    await withProject(change(files()), async (directory) => {
      const status = await runCli(["status"], { cwd: directory });
      assert.match(status.stdout, expected);
    });
  }
});

test("run, grade and report work on one split, and a look is counted per split", async () => {
  await withProject(files(), async (directory) => {
    const go = JSON.parse((await runCli(["run", "--go", "--json"], { cwd: directory })).stdout);
    assert.equal(go.ran.ran, 16, "practice only: 8 cases on 2 variants");
    await runCli(["grade"], { cwd: directory });
    const practice = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    assert.equal(practice.cases.included, 8);
    assert.equal(practice.claims.list[0].decision.finals, 1);
    await runCli(["run", "--go", "--split", "test"], { cwd: directory });
    await runCli(["grade", "--split", "test"], { cwd: directory });
    const testReport = JSON.parse(
      (await runCli(["report", "--json", "--split", "test"], { cwd: directory })).stdout,
    );
    assert.equal(testReport.claims.list[0].decision.finals, 1, "the practice look is not counted");
    assert.ok(outputs(directory).every((text) => !text.includes("INPUT-OF-exam")));
  });
});

test("a sealed split opens only with --unseal, and every opening is recorded and shown", async () => {
  await withProject(files(), async (directory) => {
    const refused = await runCli(["run", "--split", "exam"], { cwd: directory });
    assert.notEqual(refused.exitCode, EXIT_OK);
    assert.match(refused.stderr, /split exam is sealed/);
    const opened = await runCli(["run", "--go", "--split", "exam", "--unseal"], { cwd: directory });
    assert.equal(opened.exitCode, EXIT_OK, opened.stderr);
    await runCli(["grade", "--split", "exam", "--unseal"], { cwd: directory });
    const status = (await runCli(["status"], { cwd: directory })).stdout;
    assert.match(status, /sealed split exam was opened 2 times/i);
    assert.doesNotMatch(status, /--unseal|--split exam/);
    assert.match(
      (await runCli(["report"], { cwd: directory })).stdout,
      /sealed split exam was opened 2 times/i,
    );
    // Status on the sealed split itself gives no command that opens it again.
    const sealed = JSON.parse(
      (await runCli(["status", "--json", "--split", "exam", "--unseal"], { cwd: directory }))
        .stdout,
    );
    assert.ok(
      sealed.blockers.every((blocker: { next: string[] | null }) => blocker.next === null),
      JSON.stringify(sealed.blockers),
    );
  });
});

test("the run command sees one case's input and nothing of keys, parts, contexts or other splits", async () => {
  await withProject(files(), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const seen = outputs(directory);
    assert.equal(seen.length, 16);
    for (const text of seen) {
      const parsed = JSON.parse(text);
      assert.deepEqual(parsed.listing.sort(), ["input", "output"]);
      assert.match(parsed.input, /^INPUT-OF-practice-\d$/);
      const rest = JSON.stringify({ argv: parsed.argv, env: parsed.env, listing: parsed.listing });
      for (const marker of ["KEY-SECRET", "PART-SECRET", "CONTEXT-SECRET", "INPUT-OF-"]) {
        assert.ok(!rest.includes(marker), `${marker} reached the run command`);
      }
      // The input file holds this case's input alone.
      assert.ok(!parsed.input.includes("KEY-SECRET") && !parsed.input.includes("exam"));
    }
  });
});

test("import refuses a row whose case is in another split than the one named", async () => {
  await withProject(files(), async (directory) => {
    const row = {
      source: "lab",
      case: "test-0",
      variant: "left",
      repeat: 1,
      stage: "answer",
      check: "has-input",
      value: "yes",
    };
    writeFileSync(join(directory, "rows.jsonl"), JSON.stringify(row));
    const refused = await runCli(["import", "rows.jsonl"], { cwd: directory });
    assert.notEqual(refused.exitCode, EXIT_OK);
    assert.match(
      refused.stderr,
      /rows\.jsonl:1: names case test-0, which is in split test: import it with --split test/,
    );
  });
});

test("export writes only the named split's cases and trials", async () => {
  await withProject(files(), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await runCli(["run", "--go", "--split", "test"], { cwd: directory });
    const exported = (await runCli(["export"], { cwd: directory })).stdout;
    const cases = exported
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((line) => line.kind === "case")
      .map((line) => line.record);
    assert.equal(cases.length, 8);
    assert.ok(cases.every((record) => record.split === undefined));
  });
});
