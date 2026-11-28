import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_BLOCKED, EXIT_GATE_INCOMPLETE, EXIT_OK, EXIT_REGRESSION, runCli } from "./cli.ts";
import { DOCTOR_CACHE_ENV } from "./doctor.ts";
import {
  casesText,
  ECHO_AGENT,
  judgeConfig,
  KNOWN_TEXT,
  markerScript,
  reply,
  writeScript,
} from "./judge.test-data.ts";
import { withProject } from "./project.test-data.ts";
import type { ClaimDecision } from "./report.ts";
import type { Decision } from "./stats.ts";
import { gateFails, type Status } from "./status.ts";
import { Store } from "./store.ts";

/** Doctor's test question gets an answer, as a real judge's would. */
const READY = { when: "Reply with the single word: ready", text: "ready" };

/** Twelve cases: b's output is BAD on half of them, so the judge prefers a. */
const INPUTS = Array.from({ length: 12 }, (_, index) => `${index}`);
const AGENT = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const n = Number(readFileSync(process.env.MOLABEL_INPUT, "utf8"));
const settings = JSON.parse(process.env.MOLABEL_SETTINGS);
// Case 99 on variant b fails the first time only.
const once = join(dirname(process.argv[1]), "failed-once");
if (settings.n === 1 && n === 99 && !existsSync(once)) {
  writeFileSync(once, "");
  process.exit(1);
}
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), settings.n === 1 && n % 2 ? "BAD " + n : "GOOD " + n);
`;

function files(options: Parameters<typeof judgeConfig>[0] = {}, inputs = INPUTS) {
  return {
    "molabel.toml": judgeConfig({ variants: ["a", "b"], claim: true, ...options }),
    "cases.jsonl": casesText(inputs),
    "agent.mjs": AGENT,
    "known.jsonl": KNOWN_TEXT,
    "judge.json": JSON.stringify(markerScript(READY)),
  };
}

/** Runs status in both forms and checks they agree, the exit code, and that no step is human. */
async function status(directory: string, env: NodeJS.ProcessEnv): Promise<Status> {
  const json = await runCli(["status", "--json"], { cwd: directory, env });
  const text = await runCli(["status"], { cwd: directory, env });
  const parsed = JSON.parse(json.stdout) as Status;
  assert.equal(json.exitCode, parsed.final ? EXIT_OK : EXIT_BLOCKED);
  assert.equal(text.exitCode, json.exitCode);
  for (const blocker of parsed.blockers) {
    assert.ok(text.stdout.includes(blocker.message), blocker.message);
    assert.ok(
      text.stdout.includes(
        `Next: ${blocker.next === null ? "edit molabel.toml" : blocker.next.join(" ")}`,
      ),
    );
  }
  assert.doesNotMatch(json.stdout + text.stdout, /person|human|review/i);
  return parsed;
}

const first = (found: Status) => found.blockers[0];
const kinds = (found: Status) => found.blockers.map((blocker) => blocker.kind);

function envFor(directory: string): NodeJS.ProcessEnv {
  return { ...process.env, [DOCTOR_CACHE_ENV]: join(directory, "doctor-cache.json") };
}

/** Runs the command a blocker gives, as an agent following status would. */
async function follow(directory: string, env: NodeJS.ProcessEnv, found: Status): Promise<void> {
  const next = first(found)?.next;
  assert.ok(next !== null && next !== undefined && next[0] === "molabel");
  await runCli(next.slice(1), { cwd: directory, env });
}

test("with no molabel.toml, or one with an error, status says so and gives no command", async () => {
  await withProject({}, async (directory) => {
    const found = await status(directory, envFor(directory));
    assert.deepEqual(kinds(found), ["no-config"]);
    assert.equal(first(found)?.next, null);
  });
  await withProject({ "molabel.toml": "run = [" }, async (directory) => {
    const found = await status(directory, envFor(directory));
    assert.deepEqual(kinds(found), ["config-error"]);
    assert.match(first(found)?.message ?? "", /^Fix molabel.toml: molabel.toml:1: /);
  });
});

test("with no checks and no claims, status asks for both as edits", async () => {
  await withProject(
    {
      "molabel.toml": `run = ["node", "agent.mjs"]\ncases = "cases.jsonl"\nstages = ["answer"]\n[variants.a]\nn = 0\n`,
      "cases.jsonl": casesText(["1"]),
    },
    async (directory) => {
      const found = await status(directory, envFor(directory));
      assert.deepEqual(kinds(found).slice(0, 2), ["no-checks", "no-claims"]);
      assert.equal(first(found)?.next, null);
    },
  );
});

test("an agent that follows status goes route, judge, trials, grade, then final", async () => {
  await withProject(files(), async (directory) => {
    const env = envFor(directory);
    let found = await status(directory, env);
    assert.deepEqual(kinds(found), ["route-unchecked", "judge-unchecked", "trials-to-run"]);
    assert.deepEqual(first(found)?.next, ["molabel", "doctor"]);
    await follow(directory, env, found);

    found = await status(directory, env);
    assert.deepEqual(kinds(found), ["judge-unchecked", "trials-to-run"]);
    assert.deepEqual(first(found)?.next, ["molabel", "calibrate"]);
    await follow(directory, env, found);

    found = await status(directory, env);
    assert.deepEqual(kinds(found), ["trials-to-run"]);
    assert.equal(first(found)?.message, "24 trials have not run.");
    assert.deepEqual(first(found)?.next, ["molabel", "run", "--go"]);
    await follow(directory, env, found);

    found = await status(directory, env);
    assert.deepEqual(kinds(found), ["to-grade"]);
    assert.deepEqual(first(found)?.next, ["molabel", "grade"]);
    await follow(directory, env, found);

    found = await status(directory, env);
    assert.equal(found.final, true);
    assert.deepEqual(found.blockers, []);
    assert.deepEqual(found.claims, [{ name: "holds", line: "better: a beats b on good." }]);
    const text = await runCli(["status"], { cwd: directory, env });
    assert.match(text.stdout, /^Nothing blocks a decision/);
    assert.match(text.stdout, /holds: better: a beats b on good\./);
  });
});

test("a route that is not ready, and judges with no items or that failed, block with the right step", async () => {
  await withProject(files(), async (directory) => {
    const env = envFor(directory);
    writeFileSync(
      join(directory, "molabel.toml"),
      files()["molabel.toml"].replace('script = "judge.json"', 'script = "gone.json"'),
    );
    await runCli(["doctor"], { cwd: directory, env });
    const missing = await status(directory, env);
    assert.equal(first(missing)?.kind, "route-not-ready");
    assert.match(first(missing)?.message ?? "", /^Route judge is not installed: no script file/);
    assert.deepEqual(first(missing)?.next, ["molabel", "doctor", "--fresh"]);
  });
  await withProject(files(), async (directory) => {
    const env = envFor(directory);
    writeFileSync(
      join(directory, "molabel.toml"),
      files()
        ["molabel.toml"].replace('known = "known.jsonl"\n', "")
        .replace('known = "known.jsonl"', ""),
    );
    await runCli(["doctor"], { cwd: directory, env });
    const found = await status(directory, env);
    assert.equal(first(found)?.kind, "judge-no-known");
    assert.equal(first(found)?.next, null);
  });
  await withProject(files(), async (directory) => {
    const env = envFor(directory);
    writeScript(directory, { replies: [READY, { text: reply("yes") }] });
    await runCli(["doctor"], { cwd: directory, env });
    await runCli(["calibrate"], { cwd: directory, env });
    const found = await status(directory, env);
    assert.equal(first(found)?.kind, "judge-failed");
    assert.match(first(found)?.message ?? "", /yes 5\/5, no 0\/5 right/);
    assert.equal(first(found)?.next, null);
  });
});

test("failed trials are retried, and a grade stopped at a usage limit says so until a grade ends", async () => {
  await withProject(files({}, [...INPUTS, "99"]), async (directory) => {
    const env = envFor(directory);
    await runCli(["doctor"], { cwd: directory, env });
    await runCli(["calibrate"], { cwd: directory, env });
    await runCli(["run", "--go"], { cwd: directory, env });
    const retry = await status(directory, env);
    assert.deepEqual(kinds(retry), ["trials-to-retry", "to-grade"]);
    assert.equal(first(retry)?.message, "1 trials failed and can be tried again.");
    await follow(directory, env, retry);
    assert.deepEqual(kinds(await status(directory, env)), ["to-grade"]);

    writeScript(directory, {
      replies: [{ when: "GOOD 3", limit: "usage limit reached" }, ...markerScript(READY).replies],
    });
    await runCli(["grade"], { cwd: directory, env });
    const limited = await status(directory, env);
    assert.deepEqual(kinds(limited), ["usage-limit"]);
    assert.match(
      first(limited)?.message ?? "",
      /^Grading stopped at a usage limit on check good \(usage limit reached\)/,
    );
    assert.deepEqual(first(limited)?.next, ["molabel", "grade"]);
    writeScript(directory, markerScript(READY));
    await follow(directory, env, limited);
    assert.equal((await status(directory, env)).final, true);
  });
});

test("in a git repository, an edit after the trials ran says the tree changed", async () => {
  await withProject(files(), async (directory) => {
    const env = envFor(directory);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: directory, stdio: "ignore" });
    git("init", "-q");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", ".");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
    await runCli(["doctor"], { cwd: directory, env });
    await runCli(["calibrate"], { cwd: directory, env });
    await runCli(["run", "--go"], { cwd: directory, env });
    writeFileSync(join(directory, "agent.mjs"), `${AGENT}\n// edited\n`);
    const found = await status(directory, env);
    assert.equal(first(found)?.kind, "tree-changed");
    assert.equal(
      first(found)?.message,
      "The working tree changed since the trials of a, b ran, so 24 trials run again.",
    );
    assert.deepEqual(first(found)?.next, ["molabel", "run", "--go"]);
  });
});

/** A decided result with only the fields the gate reads set. */
function decided(
  result: Decision["result"],
  options: { weak?: boolean; reason?: Decision["reason"] } = {},
): ClaimDecision {
  return {
    state: "decided",
    finals: 1,
    recorded: true,
    result,
    reason: options.reason ?? null,
    weak: options.weak ?? false,
  } as ClaimDecision;
}

test("gate fails a final worse; strict also fails what did not complete", () => {
  const cases: [string, ClaimDecision, boolean, boolean][] = [
    ["worse", decided("worse"), true, true],
    ["weak worse", decided("worse", { weak: true }), false, true],
    ["interim", decided("interim"), false, true],
    ["incomplete", decided("cannot tell", { reason: "incomplete" }), false, true],
    [
      "too many unknown",
      decided("cannot tell", { reason: "too many unknown verdicts" }),
      false,
      false,
    ],
    ["too few cases", decided("cannot tell", { reason: "too few cases" }), false, false],
    ["cannot tell", decided("cannot tell"), false, false],
    ["better", decided("better"), false, false],
    ["weak better", decided("better", { weak: true }), false, false],
    ["no plan", { state: "no plan" }, false, true],
    ["judge not checked", { state: "judge not checked", status: "x" }, false, true],
  ];
  for (const [name, decision, plain, strict] of cases) {
    assert.equal(gateFails(decision, false), plain, `${name}, plain`);
    assert.equal(gateFails(decision, true), strict, `${name}, strict`);
  }
});

test("gate exits 3 on a worse claim, 6 on a strict incomplete one, and stores nothing", async () => {
  await withProject(files(), async (directory) => {
    const env = envFor(directory);
    const interim = await runCli(["gate"], { cwd: directory, env });
    assert.equal(interim.exitCode, EXIT_OK);
    assert.match(interim.stdout, /ok {3}holds: no decision/);
    assert.equal(
      (await runCli(["gate", "--strict"], { cwd: directory, env })).exitCode,
      EXIT_GATE_INCOMPLETE,
    );
    for (const step of [["doctor"], ["calibrate"], ["run", "--go"], ["grade"]]) {
      await runCli(step, { cwd: directory, env });
    }
    const better = await runCli(["gate", "--strict", "--json"], { cwd: directory, env });
    assert.equal(better.exitCode, EXIT_OK);
    assert.equal(JSON.parse(better.stdout).passed, true);
    const store = new Store(join(directory, ".molabel"));
    const looks = store.list("decision").length;
    store.close();
    assert.equal(looks, 0, "gate stores no look");
    // The same comparison the other way round is worse.
    const config = files()
      ["molabel.toml"].replace('left = "a"', 'left = "b"')
      .replace('right = "b"', 'right = "a"');
    writeFileSync(join(directory, "molabel.toml"), config);
    await runCli(["run", "--go"], { cwd: directory, env });
    const worse = await runCli(["gate"], { cwd: directory, env });
    assert.equal(worse.exitCode, EXIT_REGRESSION, worse.stdout);
    assert.match(worse.stdout, /FAIL holds: worse: b is worse than a on good\./);
  });
});

test("the JSON Lines export holds every record once, in order, and reads back to the same keys", async () => {
  await withProject(files(), async (directory) => {
    const env = envFor(directory);
    for (const step of [["doctor"], ["calibrate"], ["run", "--go"], ["grade"], ["report"]]) {
      await runCli(step, { cwd: directory, env });
    }
    const exported = await runCli(["export"], { cwd: directory, env });
    assert.equal(exported.exitCode, EXIT_OK);
    const lines = exported.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    const store = new Store(join(directory, ".molabel"));
    const all = store.all();
    const { keyOf } = await import("./records.ts");
    store.close();
    assert.equal(lines.length, all.length);
    assert.deepEqual(
      lines.map((line) => line.key),
      all.map((entry) => entry.key),
    );
    assert.equal(new Set(lines.map((line) => `${line.kind} ${line.key}`)).size, lines.length);
    for (const line of lines) {
      assert.equal(keyOf(line.record), line.key);
      assert.equal(line.record.kind, line.kind);
    }
    for (const kind of ["case", "trial", "verdict", "calibration", "usage", "decision", "plan"]) {
      assert.ok(
        lines.some((line) => line.kind === kind),
        kind,
      );
    }
    const written = await runCli(["export", "--out", "store.jsonl"], { cwd: directory, env });
    assert.match(written.stdout, /^Wrote .*store\.jsonl/);
    const markdown = await runCli(["export", "--markdown"], { cwd: directory, env });
    assert.match(
      markdown.stdout,
      /^## MoLabel report\n\n- \*\*holds\*\*: better: a beats b on good\./,
    );
    assert.match(markdown.stdout, /```text\n[\s\S]*Check good, on stage answer/);
  });
});
