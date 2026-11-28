// `molabel init`, end to end: on a fresh copy of the toy-agent fixture with its molabel.toml
// deleted, run init, fill every line it marked as a guess or a placeholder from the fixed
// answers in init-answers.json, then follow `status --json` to a final decision. It fails if
// init marks a line the answers do not cover, if a blocker has no command, if a blocker comes
// back right after its command, or after MAX_STEPS steps. No model is called.
//
//   node scripts/init-test.mjs
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));
const ANSWERS = JSON.parse(readFileSync(new URL("./init-answers.json", import.meta.url), "utf8"));
const MAX_STEPS = 8;

function fail(message) {
  console.error(`init-test: ${message}`);
  process.exit(1);
}

/** Fills each marked line from the answers, renames tables, and returns the new text. */
function fill(text) {
  let table = "";
  let filled = 0;
  const lines = text.split("\n").map((line) => {
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      table = header[1];
      const renamed = ANSWERS.tables[table];
      return renamed === undefined ? line : `[${renamed}]`;
    }
    const marked = /^([a-z_]+) = .*# (GUESS|FILL IN):/.exec(line);
    if (marked) {
      const key = table === "" ? marked[1] : `${table}.${marked[1]}`;
      const answer = ANSWERS.lines[key];
      if (answer === undefined) {
        fail(`init marked ${key}, and the answers do not cover it: ${line}`);
      }
      filled += 1;
      return answer;
    }
    return ANSWERS.replace[line] ?? line;
  });
  return { text: lines.join("\n"), filled };
}

const root = mkdtempSync(join(tmpdir(), "molabel-init-test-"));
try {
  const project = join(root, "toy-agent");
  cpSync(FIXTURE, project, { recursive: true });
  rmSync(join(project, "molabel.toml"));
  const molabel = (args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 300_000,
    });

  const made = molabel(["init", "--json"]);
  if (made.status !== 0) {
    fail(`init exited ${made.status}: ${made.stderr}`);
  }
  const result = JSON.parse(made.stdout);
  const before = molabel(["status", "--json"]);
  const blocked = JSON.parse(before.stdout).blockers[0];
  if (blocked.kind !== "config-error") {
    fail(`before filling, status said ${blocked.kind}, not config-error`);
  }
  console.log(`init: wrote ${result.wrote.join(", ")}; ${result.marks.length} marked lines`);
  console.log(`status before filling: ${blocked.message}`);

  const config = readFileSync(join(project, "molabel.toml"), "utf8");
  const { text, filled } = fill(config);
  if (filled !== result.marks.length) {
    fail(`filled ${filled} lines, but init marked ${result.marks.length}`);
  }
  writeFileSync(join(project, "molabel.toml"), text);

  let previous = null;
  for (let step = 1; step <= MAX_STEPS; step += 1) {
    const checked = molabel(["status", "--json"]);
    const status = JSON.parse(checked.stdout);
    if (status.final) {
      console.log(`final after ${step - 1} commands:`);
      for (const claim of status.claims) {
        console.log(`  ${claim.name}: ${claim.line}`);
      }
      process.exit(0);
    }
    const [blocker] = status.blockers;
    if (blocker.next === null) {
      fail(`blocker ${blocker.kind} has no command: ${blocker.message}`);
    }
    if (
      previous !== null &&
      previous.kind === blocker.kind &&
      previous.message === blocker.message
    ) {
      fail(`no progress: ${blocker.kind} came back after ${previous.next.join(" ")}`);
    }
    const ran = molabel(blocker.next.slice(1));
    console.log(`step ${step}: ${blocker.kind} -> ${blocker.next.join(" ")} (exit ${ran.status})`);
    previous = blocker;
  }
  fail(`no final decision after ${MAX_STEPS} steps`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
