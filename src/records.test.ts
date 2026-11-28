import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, hashJson, keyOf, RECORD_KINDS } from "./records.ts";
import { SAMPLES } from "./samples.test-data.ts";

// Pinned keys. A change here means stored records would no longer be found under their old names.
const PINNED: Record<string, string> = {
  case: "d78c038443ccb59a64e226be31c66a7571178ec654d5c8067fdebff7aed73788",
  variant: "7b903464c39927eda0c45682bb6982e43b2adb235f3b1fa9e518ad8947004aad",
  output: "f63cc8edc5a9c1247aae0654480b537b553d1ba28616d628cb7bc5c6d157373e",
  trial: "552b3efc503f721ce2dc176cbe77050a263410e620fd5f03c8bf1c7e29b5fb89",
  check: "69d92a09ef6181f904e282972fb43afb2e677c7a32d21a4a712c3d90990df18b",
  grader: "f9fdf364b8a46b58be81516b87ff178c7e6dfac03087df3dd312bf52e68c5d2d",
  verdict: "ab4c6015ac7bedcf90d01a74f52793dede1be812d056df740809ecc7621014c6",
  measurement: "ae2b626a663bd7ad9a0593579186afcc589994b6e026c1d906353d12eb1de42b",
  claim: "cbfc9a9ee1523a732f02d254b467de0d9bc54776768797105874fd059104eef2",
};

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

test("a trial run under other evaluation settings is a different trial", () => {
  const trial = SAMPLES.find((sample) => sample.kind === "trial");
  assert.ok(trial?.kind === "trial");
  assert.notEqual(keyOf({ ...trial, evaluation: "7".repeat(64) }), keyOf(trial));
  assert.equal(keyOf({ ...trial, status: "failed", reason: "timeout" }), keyOf(trial));
});
