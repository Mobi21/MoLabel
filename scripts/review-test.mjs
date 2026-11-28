// `molabel review`, end to end, with no browser: on a fresh copy of the toy-agent fixture with a
// person check added, start `molabel review --limit 10`, read its address from what it prints,
// and drive the queue over HTTP exactly as the page's script does: the token from the address
// fragment in a header, GET /api/next, POST /api/answer. Ten answers: eight pass or fail, one
// "cannot say", and one correction of the first answer. Then check the store, report and status.
//
//   node scripts/review-test.mjs
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../dist/store.js";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

function fail(message) {
  console.error(`review-test: ${message}`);
  process.exit(1);
}

const PERSON = `
[checks.looks-right]
by = "person"
stage = "answer"
key = true
question = "Is this sum the reference answer?"
`;

const root = mkdtempSync(join(tmpdir(), "molabel-review-test-"));
const project = join(root, "toy-agent");
let child;
try {
  cpSync(FIXTURE, project, { recursive: true });
  appendFileSync(join(project, "molabel.toml"), PERSON);
  const molabel = (...args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  molabel("run", "--go");
  molabel("grade");
  const before = JSON.parse(molabel("status", "--json").stdout);
  const waiting = before.blockers.find((blocker) => blocker.kind === "needs-person");
  if (waiting === undefined || waiting.next.join(" ") !== "molabel review") {
    fail(`status did not ask for molabel review: ${JSON.stringify(before.blockers)}`);
  }
  const slotsBefore = Number(waiting.message.split(" ")[0]);
  console.log(`status before: ${waiting.message} Next: ${waiting.next.join(" ")}`);

  child = spawn(
    process.execPath,
    [BIN, "review", "--limit", "10", "--seed", "2026", "--reviewer", "ci"],
    {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  const exited = new Promise((resolve) => child.once("close", resolve));
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no address printed: ${stderr}`)), 60_000);
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
      const found = /at (http:\/\/127\.0\.0\.1:\d+\/#\S+)/.exec(stderr);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    });
  });
  const address = new URL(url);
  const token = address.hash.slice(1);
  const origin = address.origin;
  // As the page: the token from the fragment, in a header, on every request.
  const call = async (method, path, body) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        "x-molabel-token": token,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      fail(`${method} ${path} gave ${response.status}`);
    }
    return response.json();
  };

  let state = await call("GET", "/api/next");
  console.log(`queue: ${state.total} items, ${state.left} left`);
  const answered = [];
  for (let index = 0; index < 9; index += 1) {
    const item = state.item;
    const answer = index === 4 ? "skip" : item.output.trim() === item.key ? "yes" : "no";
    answered.push({ id: item.id, answer });
    state = await call("POST", "/api/answer", {
      id: item.id,
      answer,
      note: index === 0 ? "first look" : null,
    });
  }
  // Back one to the first item, and change its answer.
  const first = await call("GET", `/api/item/${answered[0].id}`);
  if (first.item.previous === null) {
    fail("the first item shows no earlier answer");
  }
  const corrected = answered[0].answer === "yes" ? "no" : "yes";
  await call("POST", "/api/answer", { id: answered[0].id, answer: corrected, note: "corrected" });
  const code = await exited;
  if (code !== 0) {
    fail(`review exited ${code}: ${stderr}`);
  }
  // The address line is the one place the token is printed, for the person to open.
  const logLines = stderr.split("\n").filter((line) => !line.startsWith("Review "));
  if (
    !logLines.some((line) => line.startsWith("answered")) ||
    logLines.some((line) => line.includes(token)) ||
    stdout.includes(token)
  ) {
    fail("the log lines are missing, or one holds the token");
  }
  console.log(`review: ${stdout.trim()}`);

  const store = new Store(join(project, ".molabel"));
  const people = new Set(
    store
      .list("grader")
      .filter((entry) => entry.record.by === "person")
      .map((entry) => entry.key),
  );
  const verdicts = store
    .list("verdict")
    .map((entry) => entry.record)
    .filter((record) => people.has(record.grader));
  const reviews = store.list("review").map((entry) => entry.record);
  store.close();
  if (verdicts.length !== 10) {
    fail(`expected 10 person verdicts, found ${verdicts.length}`);
  }
  if (verdicts.filter((record) => record.value.type === "unknown").length !== 1) {
    fail("expected one cannot-say verdict");
  }
  if (verdicts.filter((record) => record.revision === 2).length !== 1) {
    fail("expected one correction");
  }
  if (reviews.length !== 1 || reviews[0].seed !== 2026 || reviews[0].reviewer !== "ci") {
    fail(`the review session is not stored as expected: ${JSON.stringify(reviews)}`);
  }
  console.log(
    "store: 10 person verdicts by reviewer ci (one cannot say, one correction), seed 2026 stored",
  );

  const report = JSON.parse(molabel("report", "--json").stdout);
  const check = report.checks.find((entry) => entry.name === "looks-right");
  const graded = check.variants.reduce((sum, row) => sum + row.graded, 0);
  if (graded < 9) {
    fail(`report counts ${graded} answered slots`);
  }
  console.log(
    `report: looks-right has ${graded} answered slots across both variants (shared outputs count on each)`,
  );

  const after = JSON.parse(molabel("status", "--json").stdout);
  const left = after.blockers.find((blocker) => blocker.kind === "needs-person");
  const slotsAfter = left === undefined ? 0 : Number(left.message.split(" ")[0]);
  if (slotsAfter !== slotsBefore - graded) {
    fail(`status still waits on ${slotsAfter} slots; expected ${slotsBefore - graded}`);
  }
  console.log(`status after: ${left === undefined ? "no person step left" : left.message}`);
} finally {
  child?.kill();
  rmSync(root, { recursive: true, force: true });
}
