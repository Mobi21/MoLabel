// `molabel status`, end to end: on a fresh copy of the toy-agent fixture with a fake-route
// judge added, starting from an empty store, a loop runs `status --json`, runs exactly the
// command its first blocker gives, and repeats until nothing blocks. It fails when a blocker
// has no command, when the same blocker comes back right after its command ran (no progress),
// or after MAX_STEPS steps. Every command runs with its input closed, so nothing can wait for
// a person. Doctor's cache goes to a temporary file through MOLABEL_DOCTOR_CACHE.
//
//   node scripts/status-test.mjs [--show]
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));
const MAX_STEPS = 12;
const EXIT_BLOCKED = 5;
const show = process.argv.includes("--show");

function fail(message) {
  console.error(`status-test: ${message}`);
  process.exit(1);
}

const reply = (answer) =>
  JSON.stringify({ verdicts: [{ item: 1, answer, reason: `scripted ${answer}` }] });

const JUDGE = `
[routes.judge]
type = "fake"
script = "judge.json"

# A judge that says yes to every sum, checked on known-answer items first.
[checks.judged]
by = "judge"
stage = "answer"
route = "judge"
key = true
question = "Is the sum in the output the reference answer?"
known = "known.jsonl"

[claims.judge-agrees]
text = "The judge likes careful answers at least as much"
measure = "judged"
left = "careful"
right = "sloppy"
`;

const root = mkdtempSync(join(tmpdir(), "molabel-status-test-"));
try {
  const project = join(root, "toy-agent");
  cpSync(FIXTURE, project, { recursive: true });
  appendFileSync(join(project, "molabel.toml"), JUDGE);
  writeFileSync(
    join(project, "judge.json"),
    JSON.stringify({
      replies: [{ when: "KNOWN-NO", text: reply("no") }, { text: reply("yes") }],
    }),
  );
  writeFileSync(
    join(project, "known.jsonl"),
    [
      ...Array.from({ length: 5 }, (_, i) => ({ output: `KNOWN-YES ${i}`, answer: "yes" })),
      ...Array.from({ length: 5 }, (_, i) => ({ output: `KNOWN-NO ${i}`, answer: "no" })),
    ]
      .map((item) => JSON.stringify(item))
      .join("\n"),
  );
  const env = { ...process.env, MOLABEL_DOCTOR_CACHE: join(root, "doctor.json") };
  const molabel = (args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 300_000,
    });

  let previous = null;
  for (let step = 1; step <= MAX_STEPS; step += 1) {
    const checked = molabel(["status", "--json"]);
    const status = JSON.parse(checked.stdout);
    if (show) {
      console.log(`--- step ${step}: molabel status\n${molabel(["status"]).stdout}`);
    }
    if (status.final) {
      if (checked.status !== 0) {
        fail(`a final status exited ${checked.status}`);
      }
      console.log(`final after ${step - 1} commands:`);
      for (const claim of status.claims) {
        console.log(`  ${claim.name}: ${claim.line}`);
      }
      process.exit(0);
    }
    if (checked.status !== EXIT_BLOCKED) {
      fail(`a blocked status exited ${checked.status}`);
    }
    const [blocker] = status.blockers;
    if (blocker.next === null) {
      fail(`blocker ${blocker.kind} has no command: ${blocker.message}`);
    }
    const same =
      previous !== null && previous.kind === blocker.kind && previous.message === blocker.message;
    if (same) {
      fail(`no progress: ${blocker.kind} came back after ${previous.next.join(" ")}`);
    }
    if (blocker.next[0] !== "molabel") {
      fail(`the command does not start with molabel: ${blocker.next.join(" ")}`);
    }
    const ran = molabel(blocker.next.slice(1));
    console.log(`step ${step}: ${blocker.kind} -> ${blocker.next.join(" ")} (exit ${ran.status})`);
    previous = blocker;
  }
  fail(`no final decision after ${MAX_STEPS} steps`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
