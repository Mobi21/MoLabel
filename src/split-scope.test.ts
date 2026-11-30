import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./cli.ts";
import { judgeConfig, recording } from "./judge.test-data.ts";
import { readKnown } from "./judge.ts";
import { withProject } from "./project.test-data.ts";
import { asPage, raw, reviewFiles } from "./review/review.test-data.ts";
import { Store } from "./store.ts";

function fixture(pick = false) {
  const files = reviewFiles();
  files["molabel.toml"] += '\n[splits]\nexam = "sealed"\nother = "open"\nempty = "open"';
  if (pick)
    files["molabel.toml"] = (files["molabel.toml"] as string).replace(
      'question = "Is this answer fine?"',
      'answer = "pick"\nquestion = "Pick"',
    );
  files["cases.jsonl"] = JSON.stringify({ id: "s", input: "1", split: "exam", key: "exam-key" });
  return files;
}
const cli = (cwd: string, ...args: string[]) => runCli(args, { cwd });
async function review(cwd: string, answer: string | number) {
  const result = await runCli(["review", "--split", "exam", "--unseal", "--limit", "1"], {
    cwd,
    onReview: async (session) => {
      const headers = asPage(session);
      const next = JSON.parse((await raw(session.port, "/api/next", { headers })).body);
      await raw(session.port, "/api/answer", {
        method: "POST",
        headers,
        body: { id: next.item.id, answer, note: null },
      });
    },
  });
  assert.equal(result.exitCode, 0, result.stderr);
}

test("practice pick counts exclude a sealed review", async () =>
  withProject(fixture(true), async (cwd) => {
    await cli(cwd, "run", "--go", "--split", "exam", "--unseal");
    await review(cwd, 0);
    const report = JSON.parse((await cli(cwd, "report", "--json")).stdout);
    assert.equal(report.picks[0].positions[0].picked, 0);
  }));

test("export follows verdict context even when outputs match", async () => {
  const files = fixture();
  files["cases.jsonl"] += `\n${JSON.stringify({ id: "p", input: "1", key: "practice-key" })}`;
  files["molabel.toml"] += '\n[checks.correct]\nstage="answer"\ntype="equals"\nkey=true';
  await withProject(files, async (cwd) => {
    await cli(cwd, "run", "--go", "--split", "exam", "--unseal");
    await cli(cwd, "grade", "--split", "exam", "--unseal");
    await cli(cwd, "run", "--go");
    const records = (await cli(cwd, "export")).stdout
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert.equal(records.filter((x) => x.kind === "verdict").length, 0);
  });
});

test("moving a practice case to exam hides its history from export", async () => {
  const files = fixture();
  files["cases.jsonl"] = JSON.stringify({ id: "moved", input: "1" });
  await withProject(files, async (cwd) => {
    await cli(cwd, "run", "--go");
    writeFileSync(
      join(cwd, "cases.jsonl"),
      JSON.stringify({ id: "moved", input: "1", split: "exam" }),
    );
    assert.doesNotMatch(
      (await cli(cwd, "export")).stdout,
      /"kind":"(?:case|trial|decision|plan|output)"/,
    );
  });
});

test("gold uses a different default destination for exam", async () =>
  withProject(fixture(), async (cwd) => {
    const practice = await cli(cwd, "gold");
    const exam = await cli(cwd, "gold", "--split", "exam", "--unseal");
    assert.notEqual(practice.stdout, exam.stdout);
    assert.equal(exam.exitCode, 0);
  }));

test("practice calibration refuses sealed gold even at an explicit path", async () =>
  withProject(fixture(), async (cwd) => {
    await cli(cwd, "run", "--go", "--split", "exam", "--unseal");
    await review(cwd, "yes");
    const file = join(cwd, "known.jsonl");
    await cli(cwd, "gold", "--split", "exam", "--unseal", "--out", file);
    assert.ok(readFileSync(file, "utf8").includes("exam-key"));
    assert.throws(() => readKnown(file), /split exam/);
    writeFileSync(join(cwd, "molabel.toml"), judgeConfig());
    writeFileSync(join(cwd, "cases.jsonl"), JSON.stringify({ id: "p", input: "practice" }));
    const route = recording();
    const result = await runCli(["calibrate", "--json"], { cwd, routes: route.maker });
    assert.match(result.stdout, /split exam/);
    assert.deepEqual(route.prompts, []);
  }));

test("programmatic split requires authorization", async () =>
  withProject(fixture(), async (cwd) => {
    const result = await runCli(["report", "--json"], { cwd, split: "exam" });
    assert.match(result.stderr, /is sealed/);
  }));

test("a sealed split reports trials that ran while open", async () => {
  const files = fixture();
  const config = files["molabel.toml"] as string;
  files["molabel.toml"] = config.replace('exam = "sealed"', 'exam = "open"');
  await withProject(files, async (cwd) => {
    await cli(cwd, "run", "--go", "--split", "exam");
    writeFileSync(join(cwd, "molabel.toml"), config);
    assert.match(
      (await cli(cwd, "status")).stdout,
      /2 trials of sealed split exam ran while it was open/i,
    );
    assert.equal(
      JSON.parse((await cli(cwd, "run", "--go", "--split", "exam", "--unseal", "--json")).stdout)
        .ran.ran,
      0,
    );
  });
});

test("empty splits have distinct plans", async () =>
  withProject(fixture(), async (cwd) => {
    await cli(cwd, "run", "--go", "--split", "empty");
    assert.equal(
      JSON.parse((await cli(cwd, "report", "--split", "other", "--json")).stdout).planSaved,
      false,
    );
  }));

test("claims use the first run of their own split", async () =>
  withProject(fixture(), async (cwd) => {
    await cli(cwd, "run", "--go", "--split", "exam", "--unseal");
    const file = join(cwd, "molabel.toml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(/(\[claims\.[^\]]+\]\s*text = ")[^"]+/, "$1Edited"),
    );
    await cli(cwd, "run", "--go");
    const report = JSON.parse((await cli(cwd, "report", "--json")).stdout);
    assert.equal(report.claims.changed, false);
  }));

test("same-millisecond openings count separately", async (t) =>
  withProject(fixture(), async (cwd) => {
    t.mock.timers.enable({ apis: ["Date"], now: 12345 });
    for (let n = 1; n <= 2; n++) {
      const report = JSON.parse(
        (await cli(cwd, "report", "--split", "exam", "--unseal", "--json")).stdout,
      );
      assert.equal(report.sealed[0].opened, n);
    }
  }));

test("status refusal gives no opening instruction", async () =>
  withProject(fixture(), async (cwd) => {
    assert.doesNotMatch((await cli(cwd, "status", "--split", "exam")).stderr, /--unseal/);
  }));

test("doctor commands from named-split status are runnable", async () => {
  const files = fixture();
  files["molabel.toml"] = `${judgeConfig({})}\n[splits]\nexam="open"`;
  await withProject(files, async (cwd) => {
    const result = await cli(cwd, "status", "--split", "exam", "--json");
    const status = JSON.parse(result.stdout);
    assert.deepEqual(
      status.blockers.find((b: { kind: string }) => b.kind === "route-unchecked").next,
      ["molabel", "doctor"],
    );
  });
});

test("default gold destinations distinguish split names differing only in case", async () => {
  const files = fixture();
  files["molabel.toml"] += '\nExam = "sealed"';
  await withProject(files, async (cwd) => {
    const lower = await cli(cwd, "gold", "--split", "exam", "--unseal");
    const upper = await cli(cwd, "gold", "--split", "Exam", "--unseal");
    assert.equal(upper.exitCode, 0, upper.stderr);
    assert.notEqual(lower.stdout.toLowerCase(), upper.stdout.toLowerCase());
  });
});

test("practice cannot reuse an unscoped person verdict for a matching output", async () => {
  const files = fixture();
  files["cases.jsonl"] += `\n${JSON.stringify({ id: "p", input: "1", key: "practice-key" })}`;
  await withProject(files, async (cwd) => {
    await cli(cwd, "run", "--go", "--split", "exam", "--unseal");
    await review(cwd, "yes");
    const store = new Store(join(cwd, ".molabel"));
    try {
      const answered = store.list("verdict")[0];
      assert.ok(answered);
      store.commit({ records: [{ ...answered.record, context: null, note: "exam-only note" }] });
    } finally {
      store.close();
    }
    await cli(cwd, "run", "--go");
    await cli(cwd, "gold");
    assert.doesNotMatch(readFileSync(join(cwd, "gold", "fine.jsonl"), "utf8"), /exam-only note/);
  });
});
