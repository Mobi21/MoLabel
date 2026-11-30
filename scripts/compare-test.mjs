// `molabel compare`, end to end, on a git repository made from the toy-agent fixture whose
// agent imports a package from node_modules, which is not committed:
//
//   worse        a commit that drops carries: compare HEAD~1 says "worse", exits 3, and the
//                worktree's node_modules is linked from the main checkout
//   again        the same command runs 0 trials
//   edit         an uncommitted edit runs only the working tree's 50 trials
//   mid-run      a file written while the trials run: all 50 are discarded, exit 1
//   rerun        with the file removed, the tree is the one they ran under, and all 50 run
//                again as attempt 2: none of the discarded trials is reused
//   clean        molabel clean removes the worktree and leaves node_modules alone
//
// The worktrees go to a temporary home through MOLABEL_WORKTREES, never the user's cache.
//
//   node scripts/compare-test.mjs
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));
const EXIT_REGRESSION = 3;
const EXIT_TRIALS_FAILED = 1;
const EDIT_AFTER = 5;

const AGENT = `// The toy agent, with its arithmetic in the toy-math package.
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { add } from "toy-math";

const CARRY = true;

// With TOY_EDIT_DIR, the call after the TOY_EDIT_AFTER-th writes TOY_EDIT_FILE.
const editDirectory = process.env.TOY_EDIT_DIR;
if (editDirectory) {
  for (let number = 1; ; number += 1) {
    try {
      closeSync(openSync(join(editDirectory, \`call-\${number}\`), "wx"));
      if (number === Number(process.env.TOY_EDIT_AFTER) + 1) {
        writeFileSync(process.env.TOY_EDIT_FILE, "written during the run");
      }
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

const [a, b] = readFileSync(process.env.MOLABEL_INPUT, "utf8").split("+").map(Number);
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), String(add(a, b, CARRY)));
`;

const TOY_MATH = `export function add(x, y, carry) {
  if (carry) return x + y;
  let sum = 0;
  for (let place = 1; x > 0 || y > 0; place *= 10) {
    sum += (((x % 10) + (y % 10)) % 10) * place;
    x = Math.floor(x / 10);
    y = Math.floor(y / 10);
  }
  return sum;
}
`;

const INSTALL = `// Installs the vendored package, as npm ci would.
import { cpSync } from "node:fs";
import { join } from "node:path";
const here = import.meta.dirname;
cpSync(join(here, "vendor", "toy-math"), join(here, "node_modules", "toy-math"), { recursive: true });
`;

const CONFIG = `run = ["node", "{project}/agent.mjs"]
cases = "cases.jsonl"
stages = ["answer"]
concurrency = 4
timeout = 30
# A fresh worktree has no node_modules: link the main checkout's while the lockfiles match,
# and install otherwise.
setup = ["node", "{project}/install.mjs"]
link = ["node_modules"]

[splits]
test = "sealed"

[checks.correct]
stage = "answer"
type = "equals"
key = true
`;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const home = mkdtempSync(join(tmpdir(), "molabel-compare-home-"));

function molabel(project, args, env = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: project,
    env: { ...process.env, MOLABEL_WORKTREES: home, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function compareJson(project, env) {
  const result = await molabel(project, ["compare", "HEAD~1", "--json"], env);
  try {
    return { ...result, facts: JSON.parse(result.stdout) };
  } catch {
    throw new Error(`compare --json printed no JSON (exit ${result.code})\n${result.stderr}`);
  }
}

const results = [];
function check(name, ok, detail) {
  results.push(ok);
  console.log(`${ok ? "pass" : "FAIL"}: ${name}: ${detail}`);
}

const project = mkdtempSync(join(tmpdir(), "molabel compare "));
const edits = mkdtempSync(join(tmpdir(), "molabel-edits-"));
try {
  cpSync(join(FIXTURE, "cases.jsonl"), join(project, "cases.jsonl"));
  writeFileSync(join(project, "molabel.toml"), CONFIG);
  writeFileSync(join(project, "agent.mjs"), AGENT);
  writeFileSync(join(project, "install.mjs"), INSTALL);
  mkdirSync(join(project, "vendor", "toy-math"), { recursive: true });
  writeFileSync(join(project, "vendor", "toy-math", "index.mjs"), TOY_MATH);
  writeFileSync(
    join(project, "vendor", "toy-math", "package.json"),
    '{"name":"toy-math","type":"module","exports":"./index.mjs"}\n',
  );
  writeFileSync(join(project, "package.json"), '{"name":"toy","private":true,"type":"module"}\n');
  writeFileSync(join(project, "package-lock.json"), '{"name":"toy","lockfileVersion":3}\n');
  writeFileSync(join(project, ".gitignore"), "node_modules/\n");
  writeFileSync(join(project, "notes.md"), "Notes.\n");
  execFileSync(process.execPath, [join(project, "install.mjs")]);

  git(project, "init", "-q");
  git(project, "config", "user.name", "molabel test");
  git(project, "config", "user.email", "test@molabel.invalid");
  git(project, "config", "commit.gpgsign", "false");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "careful agent");
  writeFileSync(
    join(project, "agent.mjs"),
    AGENT.replace("const CARRY = true;", "const CARRY = false;"),
  );
  git(project, "commit", "-q", "-am", "drop carries");
  const status = git(project, "status", "--porcelain=v1", "--untracked-files=all");

  const first = await molabel(project, ["compare", "HEAD~1"]);
  console.log(
    first.stdout
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n"),
  );
  const claim = first.stdout.split("\n").find((line) => line.startsWith("  correct: "));
  check(
    "a commit that makes the agent worse: compare HEAD~1 says worse and exits 3",
    claim?.trim() === "correct: worse: working tree is worse than HEAD~1 on correct." &&
      first.code === EXIT_REGRESSION,
    `exit ${first.code}; ${claim?.trim()}`,
  );
  const worktreeLine = first.stdout.split("\n").find((line) => line.startsWith("Worktree for"));
  const folder = worktreeLine?.match(/^Worktree for \S+: (.+), made now;/)?.[1] ?? "missing";
  const linked = lstatSync(join(folder, "node_modules"), { throwIfNoEntry: false });
  check(
    "the worktree is in the worktrees home, outside the project, and its node_modules is a link",
    folder.startsWith(home) &&
      linked?.isSymbolicLink() === true &&
      /node_modules linked/.test(worktreeLine ?? ""),
    worktreeLine ?? "no worktree line",
  );
  check(
    "the user's git status is unchanged",
    git(project, "status", "--porcelain=v1", "--untracked-files=all") === status,
    JSON.stringify(git(project, "status", "--porcelain=v1", "--untracked-files=all")),
  );

  const again = await compareJson(project);
  check(
    "the same command again runs 0 trials and reuses the worktree",
    again.facts.plan.ran.ran === 0 && again.facts.worktree.made === false,
    `exit ${again.code}; ran ${again.facts.plan.ran.ran}; worktree made ${again.facts.worktree.made}`,
  );

  appendFileSync(join(project, "notes.md"), "An uncommitted edit.\n");
  const edited = await compareJson(project);
  check(
    "an uncommitted edit runs only the working tree's trials",
    edited.facts.ran.working === 50 &&
      edited.facts.ran.ref === 0 &&
      edited.code === EXIT_REGRESSION,
    `exit ${edited.code}; working tree ${edited.facts.ran.working}, HEAD~1 ${edited.facts.ran.ref}`,
  );

  appendFileSync(join(project, "notes.md"), "Another edit, so there is something to run.\n");
  const midRun = join(project, "written-mid-run.txt");
  const changed = await compareJson(project, {
    TOY_EDIT_DIR: edits,
    TOY_EDIT_AFTER: String(EDIT_AFTER),
    TOY_EDIT_FILE: midRun,
  });
  check(
    "a file written while the trials run discards them, exit 1",
    changed.code === EXIT_TRIALS_FAILED &&
      changed.facts.ran.working === 50 &&
      changed.facts.discarded === 50 &&
      /The working tree changed while its trials ran/.test(changed.stderr),
    `exit ${changed.code}; ran ${changed.facts.ran.working}, discarded ${changed.facts.discarded}; ${changed.stderr.trim().split("\n").at(-1)}`,
  );

  rmSync(midRun);
  const rerun = await compareJson(project);
  const attempts = rerun.stderr
    .split("\n")
    .filter((line) => line.startsWith("["))
    .map((line) => line.match(/attempt (\d+)/)?.[1]);
  check(
    "back on the tree they ran under, none of the discarded trials is reused",
    rerun.facts.plan.trials.done === 50 &&
      rerun.facts.plan.trials.toRun === 50 &&
      rerun.facts.ran.working === 50 &&
      attempts.length === 50 &&
      attempts.every((attempt) => attempt === "2") &&
      rerun.code === EXIT_REGRESSION,
    `exit ${rerun.code}; ${rerun.facts.plan.trials.done} done before the run, working tree ran ${rerun.facts.ran.working}, attempts ${[...new Set(attempts)].join(",")}`,
  );

  const clean = await molabel(project, ["clean"]);
  check(
    "molabel clean removes the worktree and leaves the linked folder alone",
    clean.code === 0 &&
      !existsSync(folder) &&
      readFileSync(join(project, "node_modules", "toy-math", "index.mjs"), "utf8") === TOY_MATH,
    clean.stdout.trim(),
  );
} finally {
  rmSync(project, { recursive: true, force: true });
  rmSync(edits, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
process.exit(results.length === 8 && results.every(Boolean) ? 0 : 1);
