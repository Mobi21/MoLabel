// Cheap live evidence, not a gate: the OpenCode judge on 40 items with planted keys, at batch
// size 1 (40 calls) and batch size 10 (4 calls). Each item is a sum, an output that gives an
// answer, and the right answer as the key; half the outputs are wrong. It prints the share of
// verdicts that differ between the two sizes, the share right at each size, and the input
// tokens per check. It costs real subscription usage, so run it by hand:
//
//   npm run build && node scripts/judge-live.mjs [model]
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../dist/config.js";
import { askJudge, defaultRouteMaker, isJudge } from "../dist/judge.js";

const MODEL = process.argv[2] ?? "opencode-go/deepseek-v4.1-flash";
const ITEMS = 40;

const items = Array.from({ length: ITEMS }, (_, index) => {
  const a = 17 + index * 7;
  const b = 25 + index * 3;
  const right = index % 2 === 0;
  const answer = right ? a + b : a + b + 1 + (index % 5);
  return {
    output: `${a} + ${b} = ${answer}`,
    key: String(a + b),
    truth: right ? "yes" : "no",
  };
});

function checkAt(batch) {
  const directory = mkdtempSync(join(tmpdir(), "molabel-judge-live-"));
  writeFileSync(join(directory, "cases.jsonl"), JSON.stringify({ id: "c", input: "x" }));
  writeFileSync(
    join(directory, "molabel.toml"),
    `run = ["node", "agent.mjs"]
cases = "cases.jsonl"
stages = ["answer"]

[routes.opencode]
type = "opencode-cli"
model = "${MODEL}"
timeout = 120

[checks.sum]
by = "judge"
stage = "answer"
route = "opencode"
key = true
batch = ${batch}
question = "Does the sum in the output give the same total as the reference answer?"
`,
  );
  const check = loadConfig(directory).checks.find(isJudge);
  rmSync(directory, { recursive: true, force: true });
  return check;
}

async function judgeAll(batch) {
  const check = checkAt(batch);
  const groups = [];
  for (let start = 0; start < ITEMS; start += batch) {
    groups.push(items.slice(start, start + batch));
  }
  // At most 4 calls at once.
  const results = new Array(groups.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let index = next++; index < groups.length; index = next++) {
        results[index] = await askJudge(check, groups[index], defaultRouteMaker);
      }
    }),
  );
  const verdicts = [];
  const usage = [];
  for (const result of results) {
    if (result.kind !== "answered") {
      throw new Error(`batch ${batch}: ${result.kind} ${result.message ?? ""}`);
    }
    verdicts.push(...result.verdicts.map((entry) => entry.value));
    usage.push(...result.usage);
  }
  const input = usage.reduce((sum, record) => sum + (record.inputTokens ?? 0), 0);
  return { verdicts, calls: usage.length, input };
}

const one = await judgeAll(1);
const ten = await judgeAll(10);
const said = (value) => (value.type === "unknown" ? "unknown" : value.type);
const right = (run) =>
  run.verdicts.filter((value, index) => said(value) === items[index].truth).length;
const unknown = (run) => run.verdicts.filter((value) => value.type === "unknown").length;
const differ = one.verdicts.filter(
  (value, index) => said(value) !== said(ten.verdicts[index]),
).length;
const pct = (n) => `${((n / ITEMS) * 100).toFixed(1)}%`;
console.log(`model ${MODEL}, ${ITEMS} items, half planted wrong`);
for (const [size, run] of [
  [1, one],
  [10, ten],
]) {
  console.log(
    `batch ${size}: ${run.calls} calls, right ${right(run)}/${ITEMS} (${pct(right(run))}), unknown ${unknown(run)}, input tokens ${run.input} (${(run.input / ITEMS).toFixed(0)} per check)`,
  );
}
console.log(
  `verdicts that differ between batch 1 and batch 10: ${differ}/${ITEMS} (${pct(differ)})`,
);
