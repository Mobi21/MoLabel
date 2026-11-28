import type { AnyRecord } from "./records.ts";
import { RECORD_VERSION } from "./records.ts";

const v = RECORD_VERSION;
const h = (letter: string): string => letter.repeat(64);

/** One fixed record of each kind. Their keys are pinned in records.test.ts. */
export const SAMPLES: readonly AnyRecord[] = [
  {
    v,
    kind: "case",
    id: "refund-01",
    family: "refund",
    group: "billing",
    heldOut: false,
    input: h("a"),
    key: h("b"),
  },
  {
    v,
    kind: "variant",
    name: "main",
    settings: { model: "small", skills: ["a", "b"] },
    tree: null,
  },
  { v, kind: "output", content: h("c"), parent: null, locator: null },
  {
    v,
    kind: "trial",
    variant: h("d"),
    case: h("5"),
    n: 0,
    attempt: 0,
    status: "complete",
    stages: [{ name: "answer", output: h("c") }],
    evaluation: h("e"),
    reason: null,
  },
  {
    v,
    kind: "check",
    name: "finds",
    by: "judge",
    answer: "pass_fail",
    ask: "Does the answer find what the key names?",
    scale: null,
  },
  {
    v,
    kind: "grader",
    by: "judge",
    identity: { route: "fake", model: "m", prompt: h("f"), batch: 1 },
  },
  {
    v,
    kind: "verdict",
    check: h("1"),
    outputs: [h("c")],
    context: null,
    grader: h("2"),
    value: { type: "unknown", reason: "the judge timed out" },
    note: null,
  },
  { v, kind: "measurement", trial: h("3"), name: "cost_usd", value: 0.04 },
  {
    v,
    kind: "claim",
    text: "It understands the conversation",
    measure: "finds",
    left: "working-tree",
    right: "main",
    improveBy: 0,
    regressBy: 0,
    claimsFile: h("4"),
  },
  {
    v,
    kind: "plan",
    evaluation: {
      run: ["node", "{project}/agent.mjs"],
      stages: ["answer"],
      cases: [h("5")],
      checks: [],
    },
    variants: [h("d")],
    slots: [{ family: "refund", case: h("5"), n: 1, stage: "answer", check: null }],
  },
  { v, kind: "run", plan: h("6"), evaluation: h("e"), claimsFile: h("4") },
];
