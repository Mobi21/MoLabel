import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, evaluationHash, hashJson, keyOf, RECORD_KINDS } from "./records.ts";
import { SAMPLES } from "./samples.test-data.ts";

// Pinned keys. A change here means stored records would no longer be found under their old names.
const PINNED: Record<string, string> = {
  case: "63d40e40ab82713e1c7bff0f17bef511aa8428c2633ee6087a4a2849cedadccd",
  variant: "7b903464c39927eda0c45682bb6982e43b2adb235f3b1fa9e518ad8947004aad",
  output: "f63cc8edc5a9c1247aae0654480b537b553d1ba28616d628cb7bc5c6d157373e",
  trial: "f43939e737d896d07460b5e498a2533b4c5dd7b9e72a3a01b361456a43e9f00b",
  check: "69d92a09ef6181f904e282972fb43afb2e677c7a32d21a4a712c3d90990df18b",
  grader: "f9fdf364b8a46b58be81516b87ff178c7e6dfac03087df3dd312bf52e68c5d2d",
  verdict: "ab4c6015ac7bedcf90d01a74f52793dede1be812d056df740809ecc7621014c6",
  measurement: "ae2b626a663bd7ad9a0593579186afcc589994b6e026c1d906353d12eb1de42b",
  claim: "7555121a7fde77a8fa5880de5cb0f999076cdb8a90f9e08d3dfd7922dc7fc38c",
  plan: "8dbb49048b874d0843ae67b1334d231fa96feda275b9f3f4d7da6ef30ac4789b",
  run: "ad07c75d25ac9ab4f7abea0345a1c00dc6d3fb7c2e448fab58952ed7d67c7f1a",
  decision: "99dd4669be2512fa736fe3eb6f485e496256a9b93409abbf9f847c06607a1b6e",
  discard: "3acd33774d0adef9fa605b3f37382f8d34ae0cbafa4bb3738bcb826304c32496",
  calibration: "94571a9402a1904e4d0c8b98ccaf4555b2c47c66ab5ec42c9c676a3a831eea75",
  usage: "1e6a623dbb8e3a2f14b1111262acd9a778deebc5fd0f2ee5e8b33435ceb88f90",
  review: "1d28b2e8b7f524e0568129734fb393a92eb6d3d9b9e152ff3caeed82ed70a70d",
};

test("a verdict's revision is part of its key, and one without keeps its old key", () => {
  const verdict = SAMPLES.find((sample) => sample.kind === "verdict");
  assert.ok(verdict);
  assert.equal(keyOf(verdict), PINNED.verdict);
  assert.equal(
    keyOf({ ...verdict, revision: 2 }),
    "af76967cd72e58beda53da884ee2938d3a7767ea6214b09093d641fc5f440952",
  );
});

test("there is one sample of every record kind", () => {
  assert.deepEqual(SAMPLES.map((sample) => sample.kind).sort(), [...RECORD_KINDS].sort());
});

for (const sample of SAMPLES) {
  test(`the key of the sample ${sample.kind} is pinned`, () => {
    assert.equal(keyOf(sample), PINNED[sample.kind]);
  });
}

test("object key order does not change a hash", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null] }), '{"a":[true,null],"b":1}');
  assert.equal(hashJson({ b: 1, a: 2 }), hashJson({ a: 2, b: 1 }));
});

test("array order does change a hash", () => {
  assert.notEqual(hashJson([1, 2]), hashJson([2, 1]));
});

test("a verdict's key ignores its value and depends on what the grader was shown", () => {
  const verdict = SAMPLES.find((sample) => sample.kind === "verdict");
  assert.ok(verdict?.kind === "verdict");
  assert.equal(keyOf({ ...verdict, value: { type: "yes" } }), keyOf(verdict));
  assert.notEqual(keyOf({ ...verdict, context: "9".repeat(64) }), keyOf(verdict));
  assert.notEqual(
    keyOf({ ...verdict, outputs: [...verdict.outputs, "8".repeat(64)] }),
    keyOf(verdict),
  );
});

test("a part is a different output from the whole it came from", () => {
  const whole = SAMPLES.find((sample) => sample.kind === "output");
  assert.ok(whole?.kind === "output");
  assert.notEqual(keyOf({ ...whole, parent: keyOf(whole), locator: "walk/3" }), keyOf(whole));
});

test("editing a case makes a new record under the same id", () => {
  const sample = SAMPLES.find((record) => record.kind === "case");
  assert.ok(sample?.kind === "case");
  const edits = [
    { input: "6".repeat(64) },
    { key: null },
    { heldOut: true },
    { family: "other" },
    { group: "other" },
  ];
  for (const edit of edits) {
    assert.notEqual(keyOf({ ...sample, ...edit }), keyOf(sample), JSON.stringify(edit));
  }
});

test("a retry is a different trial from the attempt it replaces", () => {
  const trial = SAMPLES.find((record) => record.kind === "trial");
  assert.ok(trial?.kind === "trial");
  const failed = { ...trial, status: "failed", reason: "timeout" } as const;
  const retry = { ...trial, attempt: 1 };
  assert.notEqual(keyOf(retry), keyOf(failed));
  assert.notEqual(keyOf({ ...trial, n: 1 }), keyOf(trial));
});

test("two claims that differ only in wording are different claims", () => {
  const claim = SAMPLES.find((record) => record.kind === "claim");
  assert.ok(claim?.kind === "claim");
  assert.notEqual(keyOf({ ...claim, text: "Its findings are tied to the source" }), keyOf(claim));
});

test("renaming a variant keeps its key", () => {
  const variant = SAMPLES.find((record) => record.kind === "variant");
  assert.ok(variant?.kind === "variant");
  assert.equal(keyOf({ ...variant, name: "renamed" }), keyOf(variant));
});

test("a trial run under other evaluation settings is a different trial", () => {
  const trial = SAMPLES.find((sample) => sample.kind === "trial");
  assert.ok(trial?.kind === "trial");
  assert.notEqual(keyOf({ ...trial, evaluation: "7".repeat(64) }), keyOf(trial));
  assert.equal(keyOf({ ...trial, status: "failed", reason: "timeout" }), keyOf(trial));
});

test("a plan's key changes with any slot, variant or evaluation setting", () => {
  const plan = SAMPLES.find((sample) => sample.kind === "plan");
  assert.ok(plan?.kind === "plan");
  const [slot] = plan.slots;
  assert.ok(slot);
  const edits = [
    { slots: [...plan.slots, { ...slot, n: 2 }] },
    { slots: [{ ...slot, check: "9".repeat(64) }] },
    { variants: [...plan.variants, "8".repeat(64)] },
    { evaluation: { ...plan.evaluation, stages: ["answer", "notes"] } },
  ];
  for (const edit of edits) {
    assert.notEqual(keyOf({ ...plan, ...edit }), keyOf(plan), JSON.stringify(edit));
  }
});

test("a trial's evaluation hash names the runner protocol, the command and the stages", () => {
  const plan = SAMPLES.find((sample) => sample.kind === "plan");
  assert.ok(plan?.kind === "plan");
  const settings = plan.evaluation;
  // Pinned. A change here means every stored trial stops counting.
  assert.equal(
    evaluationHash(settings),
    "a87875d3bb53da1fbf3994529140f07435ae232226a9e35082283b541622e0df",
  );
  // A trial stored before the protocol was part of the hash does not count.
  assert.notEqual(
    evaluationHash(settings),
    hashJson({ run: settings.run, stages: settings.stages }),
  );
  assert.equal(
    evaluationHash({ ...settings, cases: [], checks: ["9".repeat(64)] }),
    evaluationHash(settings),
  );
  assert.notEqual(evaluationHash({ ...settings, stages: ["other"] }), evaluationHash(settings));
});

test("a measurement's stage is part of its key, and one without a stage keeps its old key", () => {
  const sample = SAMPLES.find((record) => record.kind === "measurement");
  assert.ok(sample?.kind === "measurement");
  assert.equal(sample.stage, undefined);
  const usage = { ...sample, stage: "usage" };
  assert.notEqual(keyOf(usage), keyOf(sample));
  assert.notEqual(keyOf({ ...sample, stage: "billing" }), keyOf(usage));
  assert.equal(keyOf({ ...usage, value: 7 }), keyOf(usage));
});

test("a decision's key is its plan and comparison, not its evidence", () => {
  const decision = SAMPLES.find((sample) => sample.kind === "decision");
  assert.ok(decision?.kind === "decision");
  assert.equal(
    keyOf({ ...decision, evidence: { ...decision.evidence, interval: null } }),
    keyOf(decision),
  );
  assert.notEqual(keyOf({ ...decision, right: "8".repeat(64) }), keyOf(decision));
  assert.notEqual(keyOf({ ...decision, plan: "9".repeat(64) }), keyOf(decision));
});

test("a look by a changed grader is a different decision record", () => {
  const decision = SAMPLES.find((sample) => sample.kind === "decision");
  assert.ok(decision?.kind === "decision");
  assert.notEqual(keyOf({ ...decision, grader: "9".repeat(64) }), keyOf(decision));
});

test("a look names the trial evaluation it was made under, and an older look keeps its key", () => {
  const decision = SAMPLES.find((sample) => sample.kind === "decision");
  assert.ok(decision?.kind === "decision");
  assert.notEqual(keyOf({ ...decision, evaluation: "9".repeat(64) }), keyOf(decision));
  const { evaluation: _, ...before } = decision;
  // The key the sample had before looks named their evaluation, pinned in PR4.
  assert.equal(keyOf(before), "ea44116fffd5eacc288a1503cc2ce18009742fd4a80733202f751da6c12691e6");
});

test("a discard is named by its trial alone", () => {
  const discard = SAMPLES.find((sample) => sample.kind === "discard");
  assert.ok(discard?.kind === "discard");
  assert.equal(keyOf({ ...discard, reason: "another reason" }), keyOf(discard));
  assert.notEqual(keyOf({ ...discard, trial: "9".repeat(64) }), keyOf(discard));
});

test("the evaluation hash under runner protocol 1 is the one stored before PR5", () => {
  const plan = SAMPLES.find((sample) => sample.kind === "plan");
  assert.ok(plan?.kind === "plan");
  assert.equal(evaluationHash(plan.evaluation, 1), evaluationHash(plan.evaluation));
  assert.notEqual(evaluationHash(plan.evaluation, 2), evaluationHash(plan.evaluation));
});
