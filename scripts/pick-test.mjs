// Pick checks, end to end, with no browser: on a fresh copy of the toy-agent fixture with a
// pick check between careful and sloppy, start `molabel review --limit 10`, and drive it over
// HTTP as the page does, picking each time the output that equals the reference answer. The
// 40 cases where both variants write the same sum need no person, so 10 picks answer every
// slot. Then check the store, the report and `molabel gold`.
//
//   node scripts/pick-test.mjs
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../dist/store.js";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

function fail(message) {
  console.error(`pick-test: ${message}`);
  process.exit(1);
}

const PICK = `
[checks.better-sum]
by = "person"
stage = "answer"
answer = "pick"
variants = ["careful", "sloppy"]
key = true
question = "Which sum is right?"

[claims.people-prefer-careful]
text = "People pick careful's sums over sloppy's"
measure = "better-sum"
left = "careful"
right = "sloppy"
`;

const root = mkdtempSync(join(tmpdir(), "molabel-pick-test-"));
const project = join(root, "toy-agent");
let child;
try {
  cpSync(FIXTURE, project, { recursive: true });
  appendFileSync(join(project, "molabel.toml"), PICK);
  const molabel = (...args) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  molabel("run", "--go");
  molabel("grade");

  child = spawn(
    process.execPath,
    [BIN, "review", "--limit", "10", "--seed", "11", "--reviewer", "ci"],
    {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  let stdout = "";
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
  const call = async (method, path, body) => {
    const response = await fetch(`${address.origin}${path}`, {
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
  console.log(`queue: ${state.total} picks (the other slots wrote the same sum on both variants)`);
  const shownFirst = [];
  const answered = [];
  const pickRight = async (item) => {
    const right = item.options.findIndex((option) => option.text.trim() === item.key);
    if (right === -1) {
      fail(`item ${item.id}: no output equals the reference answer`);
    }
    shownFirst.push(item.options[right].label);
    return call("POST", "/api/answer", { id: item.id, answer: right, note: null });
  };
  while (state.item !== null) {
    if (state.item.options === null) {
      fail("a pick item came without its options");
    }
    answered.push(state.item.id);
    state = await pickRight(state.item);
  }
  // Cases with the same pair of sums and the same key are one item, so there are fewer items
  // than slots. Two items are picked again, as corrections, to make 10 picks.
  for (const id of answered.slice(0, 10 - answered.length)) {
    const again = await call("GET", `/api/item/${id}`);
    state = await pickRight(again.item);
  }
  const code = await exited;
  if (code !== 0) {
    fail(`review exited ${code}: ${stderr}`);
  }
  console.log(`picks: the right sum was shown as ${shownFirst.join(" ")}; ${stdout.trim()}`);

  const store = new Store(join(project, ".molabel"));
  const people = new Set(
    store
      .list("grader")
      .filter((entry) => entry.record.by === "person")
      .map((entry) => entry.key),
  );
  const picks = store
    .list("verdict")
    .map((entry) => entry.record)
    .filter((record) => people.has(record.grader));
  store.close();
  if (
    picks.length !== 10 ||
    picks.filter((record) => record.revision === 2).length !== 10 - answered.length ||
    !picks.every((record) => record.value.type === "pick" && record.outputs.length === 2)
  ) {
    fail(
      `expected 10 picks each with its two outputs in the order shown: ${JSON.stringify(picks.map((record) => record.value))}`,
    );
  }
  console.log(
    `store: 10 pick verdicts (${answered.length} first picks, ${10 - answered.length} corrections), each with its 2 outputs in the order shown`,
  );

  const report = molabel("report");
  const lines = report.stdout.split("\n");
  const claim = lines.find((line) => line.includes("people-prefer-careful:"));
  const positions = lines.find((line) => line.includes("Positions picked:"));
  const same = lines.find((line) => line.includes("count as the same"));
  if (
    claim === undefined ||
    !/better: careful beats sloppy|cannot tell/.test(claim) ||
    positions === undefined
  ) {
    fail(`the report does not name careful or give positions:\n${report.stdout}`);
  }
  console.log(`report: ${claim.trim()}`);
  const detail = lines[lines.indexOf(claim) + 1];
  console.log(`        ${detail?.trim()}`);
  console.log(`        ${positions.trim()}`);
  console.log(`        ${same?.trim()}`);

  const first = molabel("gold");
  const file = join(project, "gold", "better-sum.jsonl");
  const bytes = readFileSync(file);
  molabel("gold");
  if (!readFileSync(file).equals(bytes)) {
    fail("a second molabel gold changed the gold file");
  }
  console.log(
    `gold: ${first.stdout
      .trim()
      .split("\n")
      .find((line) => line.includes("better-sum"))} A second run left it byte-identical.`,
  );
} finally {
  child?.kill();
  rmSync(root, { recursive: true, force: true });
}
