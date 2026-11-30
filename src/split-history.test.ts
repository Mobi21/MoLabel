import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { withProject } from "./project.test-data.ts";
import { keyOf } from "./records.ts";
import { reviewFiles, VARIANTS } from "./review/review.test-data.ts";
import { Store } from "./store.ts";

function files() {
  const project = reviewFiles();
  project["molabel.toml"] = (project["molabel.toml"] as string).replace(
    'by = "person"\nstage = "answer"\nquestion = "Is this answer fine?"',
    'type = "equals"\nstage = "answer"\nkey = true',
  );
  return project;
}
async function cli(cwd: string, ...args: string[]) {
  const result = await runCli(args, { cwd });
  assert.ok([0, 3, 5].includes(result.exitCode), result.stderr);
  return result.stdout;
}
const cases = (values: object[]) => values.map((value) => JSON.stringify(value)).join("\n");

test("neither practice export nor report embeds sealed case keys", async () => {
  const project = files();
  project["molabel.toml"] += '\n[splits]\nexam="sealed"';
  project["cases.jsonl"] +=
    `\n${JSON.stringify({ id: "private", input: "1", key: "B", split: "exam" })}`;
  await withProject(project, async (cwd) => {
    const config = loadConfig(cwd, "exam");
    const secret = config.cases[0]?.key;
    await cli(cwd, "run", "--go", "--split", "exam", "--unseal");
    await cli(cwd, "grade", "--split", "exam", "--unseal");
    await cli(cwd, "run", "--go");
    await cli(cwd, "grade");
    await cli(cwd, "report");
    const report = await cli(cwd, "report", "--json");
    const exported = await cli(cwd, "export");
    assert.ok(!report.includes(secret));
    assert.ok(!exported.includes(secret), "foreign case key in JSONL");
    assert.ok(exported.includes('"kind":"decision"'));
    assert.ok(exported.includes('"kind":"plan"'));
  });
});
test("a stored mixed-split plan and its run cannot expose a removed case key", async () => {
  const project = files();
  await withProject(project, async (cwd) => {
    await cli(cwd, "run", "--go");
    const store = new Store(join(cwd, ".molabel"));
    const privateKey = "1".repeat(64);
    try {
      const saved = store.list("plan")[0]?.record;
      const mixed = {
        ...saved,
        evaluation: { ...saved.evaluation, cases: [...saved.evaluation.cases, privateKey] },
      };
      store.commit({ records: [mixed, { ...store.list("run")[0]?.record, plan: keyOf(mixed) }] });
    } finally {
      store.close();
    }
    const exported = await cli(cwd, "export");
    assert.ok(!exported.includes(privateKey));
    assert.equal(exported.split("\n").filter((line) => line.startsWith('{"kind":"run"')).length, 1);
  });
});
test("imports on an open split remain visible as prior exposure after sealing", async () => {
  const project = files();
  project["molabel.toml"] += '\n[splits]\nexam="open"';
  project["cases.jsonl"] = cases([{ id: "q", input: "1", split: "exam" }]);
  project["rows.jsonl"] = JSON.stringify({
    source: "lab",
    case: "q",
    variant: VARIANTS[0],
    repeat: 1,
    stage: "answer",
    check: "fine",
    value: "yes",
  });
  await withProject(project, async (cwd) => {
    await cli(cwd, "import", "rows.jsonl", "--split", "exam");
    await cli(cwd, "import", "rows.jsonl", "--split", "exam");
    writeFileSync(
      join(cwd, "molabel.toml"),
      (project["molabel.toml"] as string).replace('exam="open"', 'exam="sealed"'),
    );
    const status = await cli(cwd, "status");
    assert.match(status, /1 trial of sealed split exam was imported while it was open/i);
    assert.match(
      await cli(cwd, "report"),
      /1 trial of sealed split exam was imported while it was open/i,
    );
  });
});
test("export preserves the entire history of removed practice cases", async () => {
  await withProject(files(), async (cwd) => {
    await cli(cwd, "run", "--go");
    await cli(cwd, "grade");
    await cli(cwd, "report");
    const before = await cli(cwd, "export");
    assert.equal(
      before.split("\n").filter((line) => line.startsWith('{"kind":"trial"')).length,
      12,
    );
    writeFileSync(join(cwd, "cases.jsonl"), cases([{ id: "replacement", input: "100" }]));
    assert.equal(await cli(cwd, "export"), before);
  });
});
test("removed cases retain their own verdicts even when a sealed case returned the same bytes", async () => {
  const project = files();
  project["molabel.toml"] += '\n[splits]\nexam="sealed"';
  project["cases.jsonl"] = cases([
    { id: "old", input: "2", key: "public" },
    { id: "hidden", input: "2", key: "private", split: "exam" },
  ]);
  await withProject(project, async (cwd) => {
    await cli(cwd, "run", "--go");
    await cli(cwd, "grade");
    const before = await cli(cwd, "export");
    await cli(cwd, "run", "--go", "--split", "exam", "--unseal");
    await cli(cwd, "grade", "--split", "exam", "--unseal");
    writeFileSync(join(cwd, "cases.jsonl"), cases([{ id: "new", input: "5" }]));
    const kinds = (text: string) =>
      text.split("\n").filter((line) => line.startsWith('{"kind":"verdict"'));
    assert.ok(kinds(before).length > 0);
    assert.deepEqual(kinds(await cli(cwd, "export")), kinds(before));
  });
});
