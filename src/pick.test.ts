import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_OK, runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { readGold } from "./gold.ts";
import { casesText, KNOWN_TEXT, markerScript } from "./judge.test-data.ts";
import { readKnown } from "./judge.ts";
import { isPerson, type PersonCheck, personAnswers, pickFromSide } from "./person.ts";
import { withProject } from "./project.test-data.ts";
import type { VerdictRecord } from "./records.ts";
import { buildQueue, pickOrder } from "./review/queue.ts";
import { asPage, raw, reviewFiles, VARIANTS } from "./review/review.test-data.ts";
import { type QueueState, startReview } from "./review/server.ts";
import { wilson } from "./stats.ts";
import { Store } from "./store.ts";

/** The review fixture with a pick check between its two variants and a claim on it. */
function pickFiles(): Record<string, string> {
  const files = reviewFiles();
  const config = (files["molabel.toml"] as string)
    .replace(
      '[checks.fine]\nby = "person"\nstage = "answer"\nquestion = "Is this answer fine?"',
      '[checks.better]\nby = "person"\nstage = "answer"\nanswer = "pick"\nquestion = "Which answer is better?"',
    )
    .replace('measure = "fine"', 'measure = "better"');
  return { ...files, "molabel.toml": config };
}

async function withStore<T>(directory: string, use: (store: Store) => T | Promise<T>): Promise<T> {
  const store = new Store(join(directory, ".molabel"));
  try {
    return await use(store);
  } finally {
    store.close();
  }
}

function pickCheck(directory: string): PersonCheck {
  const check = loadConfig(directory).checks.find(isPerson);
  assert.ok(check);
  return check;
}

test("the Wilson interval matches published values, at 0 of n and n of n too", () => {
  // Newcombe (1998), Statistics in Medicine 17:857, Table I, method 3 (Wilson score).
  const published: [number, number, number, number][] = [
    [81, 263, 0.2553, 0.3662],
    [15, 148, 0.0624, 0.1605],
    [0, 20, 0, 0.1611],
    [1, 29, 0.0061, 0.1718],
  ];
  for (const [k, n, low, high] of published) {
    const found = wilson(k, n);
    assert.ok(found !== null);
    assert.ok(Math.abs(found.low - low) < 1e-4, `${k}/${n} low ${found.low}`);
    assert.ok(Math.abs(found.high - high) < 1e-4, `${k}/${n} high ${found.high}`);
  }
  // n of n mirrors 0 of n: 0/10 is 0 to z^2 / (n + z^2) = 3.8415 / 13.8415 = 0.27753.
  const none = wilson(0, 10);
  const all = wilson(10, 10);
  assert.ok(none !== null && all !== null);
  assert.ok(Math.abs(none.high - 0.27753) < 1e-5);
  assert.ok(Math.abs(all.low - (1 - 0.27753)) < 1e-5);
  assert.equal(all.high, 1);
  assert.equal(wilson(0, 0), null);
});

test("a pick resolves to the output picked, whatever order it was shown in", () => {
  const verdict = (outputs: string[], index: number): VerdictRecord => ({
    v: 1,
    kind: "verdict",
    check: "c",
    outputs,
    context: null,
    grader: "g",
    value: { type: "pick", index },
    note: null,
  });
  for (const [outputs, index, left, right] of [
    [["L", "R"], 0, "yes", "no"],
    [["L", "R"], 1, "no", "yes"],
    [["R", "L"], 0, "no", "yes"],
    [["R", "L"], 1, "yes", "no"],
  ] as const) {
    const shown = verdict([...outputs], index);
    assert.deepEqual([pickFromSide("L", shown).type, pickFromSide("R", shown).type], [left, right]);
  }
  const same = { ...verdict(["L", "R"], 0), value: { type: "same" as const } };
  assert.deepEqual([pickFromSide("L", same).type, pickFromSide("R", same).type], ["same", "same"]);
});

test("identical outputs need no person, the order is stored and replays, and no variant reaches the page", async () => {
  await withProject(pickFiles(), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const config = loadConfig(directory);
    const check = pickCheck(directory);
    await withStore(directory, async (store) => {
      // Six cases: the three even ones wrote the same output on both variants.
      const { items } = buildQueue(config, store);
      assert.equal(items.length, 3);
      assert.ok(items.every((item) => item.outputs.length === 2));
      const session = await startReview({ config, store, reviewer: "tester", seed: 99 });
      const bytes: string[] = [];
      try {
        let response = await raw(session.port, "/api/next", { headers: asPage(session) });
        bytes.push(JSON.stringify(response.headers) + response.body);
        for (
          let state = JSON.parse(response.body) as QueueState;
          state.item !== null;
          state = JSON.parse(response.body)
        ) {
          assert.equal(state.item.output, null);
          assert.deepEqual(
            state.item.options?.map((option) => option.label),
            ["A", "B"],
          );
          response = await raw(session.port, "/api/answer", {
            method: "POST",
            headers: asPage(session),
            body: { id: state.item.id, answer: 0, note: null },
          });
          bytes.push(JSON.stringify(response.headers) + response.body);
        }
      } finally {
        await session.close();
      }
      const all = Buffer.from(bytes.join(""));
      for (const word of [
        ...VARIANTS,
        ...config.variants.map((variant) => variant.key),
        directory,
      ]) {
        assert.equal(all.includes(Buffer.from(word)), false, word);
      }
      const answers = [...personAnswers(store, check).values()];
      assert.equal(answers.length, 3);
      const [review] = store.list("review").map((entry) => entry.record);
      // The order stored with each answer is the one the stored seed gives.
      for (const item of items) {
        const stored = answers.find(
          (answer) =>
            [...answer.outputs].sort().join() === item.outputs.map((entry) => entry.output).join(),
        );
        assert.ok(stored);
        assert.deepEqual(
          stored.outputs,
          pickOrder(item, review?.seed ?? 0).map((entry) => entry.output),
        );
      }
    });
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    assert.equal(report.picks[0].identical, 3);
    assert.deepEqual(
      report.picks[0].positions.map((position: { picked: number }) => position.picked),
      [3, 0],
    );
  });
});

test("the pick decision on hand-worked slots: left, right, the same, cannot say", async () => {
  await withProject(pickFiles(), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const config = loadConfig(directory);
    await withStore(directory, async (store) => {
      const session = await startReview({ config, store, reviewer: "tester", seed: 5 });
      try {
        // Case 1: left (side L) picked, +1. Case 3: right picked, -1. Case 5: cannot say.
        let state = JSON.parse(
          (await raw(session.port, "/api/next", { headers: asPage(session) })).body,
        ) as QueueState;
        while (state.item !== null) {
          const options = state.item.options ?? [];
          const text = options[0]?.text ?? "";
          const n = Number(/answer (\d)/.exec(text)?.[1]);
          const leftIndex = options.findIndex((option) => option.text.includes("side L"));
          const answer = n === 1 ? leftIndex : n === 3 ? 1 - leftIndex : "skip";
          state = JSON.parse(
            (
              await raw(session.port, "/api/answer", {
                method: "POST",
                headers: asPage(session),
                body: { id: state.item.id, answer, note: null },
              })
            ).body,
          );
        }
      } finally {
        await session.close();
      }
    });
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const decision = report.claims.list[0].decision;
    // Family differences: cases 0, 2, 4 identical, 0 each; case 1, +1; case 3, -1; case 5
    // unknown, 0.5 - 0.5 = 0. Mean 0 / 6 = 0. Counted against "better", the unknown is left 0
    // and right 1, so -1, and the mean is -1/6; against "worse", +1/6.
    assert.equal(decision.state, "decided");
    assert.ok(Math.abs(decision.interval.estimate - 0) < 1e-12);
    assert.ok(Math.abs(decision.againstBetter.estimate - -1 / 6) < 1e-12);
    assert.ok(Math.abs(decision.againstWorse.estimate - 1 / 6) < 1e-12);
    assert.equal(decision.paired, 6);
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.match(
      text,
      /Positions picked: A \d+ \(\d+\.\d%\), B \d+ \(\d+\.\d%\); the same 0; cannot say 1\./,
    );
    assert.match(
      text,
      /3 slots had the same output on every variant and count as the same, with no person asked\./,
    );
  });
});

/** One variant, a marker judge and a person check it should agree with. */
function agreementFiles(): Record<string, string> {
  return {
    "molabel.toml": [
      `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "[variants.only]",
      "n = 0",
      "[routes.judge]",
      'type = "fake"',
      'script = "judge.json"',
      "[checks.judged]",
      'by = "judge"',
      'stage = "answer"',
      'route = "judge"',
      'question = "Is it good?"',
      'known = "known.jsonl"',
      'agrees_with = "person"',
      "[checks.person]",
      'by = "person"',
      'stage = "answer"',
      'question = "Is it good?"',
    ].join("\n"),
    "cases.jsonl": casesText(["GOOD 1", "GOOD 2", "BAD 3", "BAD 4"]),
    "agent.mjs": `import { copyFileSync } from "node:fs";\nimport { join } from "node:path";\ncopyFileSync(process.env.MOLABEL_INPUT, join(process.env.MOLABEL_OUTPUT, "answer"));\n`,
    "known.jsonl": KNOWN_TEXT,
    "judge.json": JSON.stringify(markerScript()),
  };
}

/** Answers every person item: yes, except no for the output named in `no`. */
async function answerPerson(directory: string, no: string): Promise<void> {
  await withStore(directory, async (store) => {
    const session = await startReview({
      config: loadConfig(directory),
      store,
      reviewer: "pat",
      seed: 1,
    });
    try {
      let state = JSON.parse(
        (await raw(session.port, "/api/next", { headers: asPage(session) })).body,
      ) as QueueState;
      while (state.item !== null) {
        const answer = state.item.output?.includes(no) ? "no" : "yes";
        state = JSON.parse(
          (
            await raw(session.port, "/api/answer", {
              method: "POST",
              headers: asPage(session),
              body: { id: state.item.id, answer, note: `said ${answer}` },
            })
          ).body,
        );
      }
    } finally {
      await session.close();
    }
  });
}

test("judge against human counts agreement and each kind of disagreement", async () => {
  await withProject(agreementFiles(), async (directory) => {
    for (const step of [["calibrate"], ["run", "--go"], ["grade"]]) {
      await runCli(step, { cwd: directory });
    }
    // The judge says yes to GOOD and no to BAD. The person says yes to all but BAD 4.
    await answerPerson(directory, "BAD 4");
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const [entry] = report.agreement;
    assert.deepEqual(
      [entry.compared, entry.agreed, entry.judgeYesPersonNo, entry.judgeNoPersonYes],
      [4, 3, 0, 1],
    );
    const expected = wilson(3, 4);
    assert.ok(expected !== null);
    assert.ok(Math.abs(entry.interval.low - expected.low) < 1e-12);
    const text = (await runCli(["report"], { cwd: directory })).stdout;
    assert.match(
      text,
      /Judge judged against person check person\n {2}Agree on 3 of 4 outputs \(75\.0%, 95% Wilson interval 30\.1% to 95\.4%\)\. Judge yes where the person said no: 0\. Judge no where the person said yes: 1\./,
    );
  });
});

test("a gold file holds the settled answers, reads back the same, is byte-identical on a rerun, and serves as known items", async () => {
  await withProject(agreementFiles(), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    await answerPerson(directory, "BAD");
    const first = await runCli(["gold", "--check", "person"], { cwd: directory });
    assert.equal(first.exitCode, EXIT_OK, first.stderr);
    assert.match(first.stdout, /Wrote 4 settled answers of check person to .*gold.person\.jsonl\./);
    const file = join(directory, "gold", "person.jsonl");
    const bytes = readFileSync(file);
    await runCli(["gold"], { cwd: directory });
    assert.ok(readFileSync(file).equals(bytes), "a rerun writes the same bytes");

    const gold = readGold(bytes.toString("utf8"));
    const settled = await withStore(directory, (store) => [
      ...personAnswers(store, pickCheckOf(directory)).values(),
    ]);
    assert.deepEqual(
      gold.map((line) => line.verdict).sort((a, b) => a.type.localeCompare(b.type)),
      settled.map((verdict) => verdict.value).sort((a, b) => a.type.localeCompare(b.type)),
    );
    assert.deepEqual(gold.map((line) => [line.output, line.answer, line.reviewer]).sort(), [
      ["BAD 3", "no", "pat"],
      ["BAD 4", "no", "pat"],
      ["GOOD 1", "yes", "pat"],
      ["GOOD 2", "yes", "pat"],
    ]);

    // The gold file as a judge's known-answer items: the marker judge gets all four right.
    const known = readKnown(file);
    assert.equal(known.items.length, 4);
    const config = readFileSync(join(directory, "molabel.toml"), "utf8").replace(
      'known = "known.jsonl"',
      'known = "gold/person.jsonl"\nknown_min = 2',
    );
    writeFileSync(join(directory, "molabel.toml"), config);
    const checked = await runCli(["calibrate"], { cwd: directory });
    assert.equal(checked.exitCode, EXIT_OK, checked.stdout);
    assert.match(checked.stdout, /judge passed its check on 4 known-answer items: 4 right/);
  });
});

function pickCheckOf(directory: string): PersonCheck {
  return pickCheck(directory);
}
