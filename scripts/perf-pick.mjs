// Perf probe for picks: the time the server takes to answer GET /api/next on a queue of 1,000
// pick items, the median of 100 requests. The store holds 1,000 cases on 2 variants whose
// outputs all differ, so 1,000 picks of two outputs each, and the requests run one after
// another against one session. PR10's probe of single items is npm run perf:review.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../dist/config.js";
import { makePlan } from "../dist/plan.js";
import { evaluationHash, hashText, keyOf } from "../dist/records.js";
import { startReview } from "../dist/review/server.js";
import { Store } from "../dist/store.js";

const CASES = 1000;
const REQUESTS = 100;

const project = mkdtempSync(join(tmpdir(), "molabel-perf-pick-"));
try {
  writeFileSync(
    join(project, "molabel.toml"),
    [
      'run = ["node", "agent.mjs"]',
      'cases = "cases.jsonl"',
      'stages = ["answer"]',
      "[variants.a]",
      "x = 1",
      "[variants.b]",
      "x = 2",
      "[checks.fine]",
      'by = "person"',
      'stage = "answer"',
      'answer = "pick"',
      'question = "Which is better?"',
    ].join("\n"),
  );
  writeFileSync(
    join(project, "cases.jsonl"),
    Array.from({ length: CASES }, (_, i) =>
      JSON.stringify({ id: `c${i}`, input: `input ${i}` }),
    ).join("\n"),
  );
  const config = loadConfig(project);
  const evaluation = evaluationHash(config.evaluation);
  const store = new Store(join(project, ".molabel"));
  const plan = makePlan(config, [], { heldOut: false, discarded: new Set() });
  const contents = [];
  const records = [...config.cases.map((entry) => entry.record), plan.record];
  for (const variant of config.variants) {
    records.push(variant.record);
    for (const [index, entry] of config.cases.entries()) {
      const content = `${variant.name} answer ${index}`;
      const output = {
        v: 1,
        kind: "output",
        content: hashText(content),
        parent: null,
        locator: null,
      };
      contents.push(content);
      records.push(output, {
        v: 1,
        kind: "trial",
        variant: variant.key,
        case: entry.key,
        n: 1,
        attempt: 1,
        status: "complete",
        stages: [{ name: "answer", output: keyOf(output) }],
        evaluation,
        reason: null,
      });
    }
  }
  store.commit({ contents, records });
  const session = await startReview({ config, store, reviewer: "perf", seed: 1 });
  const headers = { "x-molabel-token": session.token };
  const times = [];
  for (let request = 0; request < REQUESTS; request += 1) {
    const started = process.hrtime.bigint();
    const response = await fetch(`http://127.0.0.1:${session.port}/api/next`, { headers });
    await response.json();
    times.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  await session.close();
  store.close();
  const sorted = [...times].sort((a, b) => a - b);
  const median = (sorted[REQUESTS / 2 - 1] + sorted[REQUESTS / 2]) / 2;
  console.log(`queue: ${session.total} pick items`);
  console.log(`GET /api/next: median ${median.toFixed(2)} ms of ${REQUESTS} requests`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
