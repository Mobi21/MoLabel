import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.ts";
import { hashText } from "./records.ts";
import { LineError } from "./toml.ts";

const CONFIG = [
  'run = ["node", "{project}/agent.mjs"]',
  'cases = "cases.jsonl"',
  'stages = ["answer"]',
  'held_out = ["c3"]',
  "",
  "[variants.careful]",
  "carry = true",
  "",
  "[variants.sloppy]",
  "carry = false",
].join("\n");

const CASES = [
  '{"id": "c1", "input": "1 + 1", "key": "2"}',
  '{"id": "c2", "input": "2 + 2", "family": "f", "group": "g"}',
  "",
  '{"id": "c3", "input": "3 + 3", "key": "6", "family": "f", "group": "g"}',
  '{"id": "c4", "input": "4 + 4", "heldOut": true}',
].join("\n");

function inProject<T>(files: Record<string, string>, run: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), "molabel-config-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(directory, name), text);
    }
    return run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function refusal(files: Record<string, string>): LineError {
  return inProject(files, (directory) => {
    try {
      loadConfig(directory);
    } catch (error) {
      assert.ok(error instanceof LineError, String(error));
      return error;
    }
    assert.fail("expected the config to be refused");
  });
}

test("a config and its cases load with their defaults", () => {
  const config = inProject({ "molabel.toml": CONFIG, "cases.jsonl": CASES }, loadConfig);
  assert.deepEqual(config.run, ["node", "{project}/agent.mjs"]);
  assert.deepEqual(config.stages, ["answer"]);
  assert.equal(config.trials, 1);
  assert.equal(config.concurrency, 4);
  assert.equal(config.timeoutMs, 300_000);
  assert.deepEqual(
    config.variants.map((variant) => [variant.name, variant.record.settings]),
    [
      ["careful", { carry: true }],
      ["sloppy", { carry: false }],
    ],
  );
  const records = config.cases.map((entry) => entry.record);
  assert.deepEqual(
    records.map((record) => [record.id, record.family, record.group, record.heldOut]),
    [
      ["c1", "c1", "c1", false],
      ["c2", "f", "g", false],
      ["c3", "f", "g", true],
      ["c4", "c4", "c4", true],
    ],
  );
  assert.equal(records[0]?.input, hashText("1 + 1"));
  assert.equal(records[0]?.key, hashText("2"));
  assert.equal(records[1]?.key, null);
  assert.deepEqual(config.evaluation.cases, config.cases.map((entry) => entry.key).sort());
});

test("a bad setting is refused at its line", () => {
  const error = refusal({
    "molabel.toml": CONFIG.replace('stages = ["answer"]', 'stages = ["answer"]\ntrials = 0'),
    "cases.jsonl": CASES,
  });
  assert.equal(error.message, "molabel.toml:4: trials must be a whole number of at least 1");
});

test("an unknown setting is refused at its line", () => {
  const error = refusal({ "molabel.toml": `${CONFIG}\n`.replace("held_out", "hold_out") });
  assert.equal(error.message, "molabel.toml:4: unknown setting hold_out");
});

test("a missing setting is named", () => {
  const error = refusal({ "molabel.toml": CONFIG.replace('cases = "cases.jsonl"', "") });
  assert.equal(error.message, "molabel.toml: cases is missing");
});

test("a stage that could not be a file name is refused", () => {
  const error = refusal({
    "molabel.toml": CONFIG.replace('["answer"]', '["answer", "../up"]'),
    "cases.jsonl": CASES,
  });
  assert.equal(error.line, 3);
  assert.match(error.message, /stage "\.\.\/up" must start with a letter or digit/);
});

test("two variants with the same settings are refused", () => {
  const error = refusal({
    "molabel.toml": CONFIG.replace("carry = false", "carry = true"),
    "cases.jsonl": CASES,
  });
  assert.equal(error.message, "molabel.toml:9: variant sloppy has the same settings as careful");
});

test("a case file error names the case file and line", () => {
  const error = refusal({
    "molabel.toml": CONFIG,
    "cases.jsonl": CASES.replace('"key": "6"', '"answer": "6"'),
  });
  assert.equal(error.message, "cases.jsonl:4: unknown field answer");
});

test("a family in two groups is refused", () => {
  const error = refusal({
    "molabel.toml": CONFIG,
    "cases.jsonl": CASES.replace('"family": "f", "group": "g"}', '"family": "f", "group": "h"}'),
  });
  assert.equal(
    error.message,
    "cases.jsonl:4: family f is in group g here and in group h on line 2; a family belongs to one group",
  );
});

test("a repeated case id is refused", () => {
  const error = refusal({
    "molabel.toml": CONFIG,
    "cases.jsonl": `${CASES}\n{"id": "c1", "input": "x"}`,
  });
  assert.equal(error.message, "cases.jsonl:6: case c1 is already defined on line 1");
});

test("held_out must name cases that exist", () => {
  const error = refusal({
    "molabel.toml": CONFIG.replace('["c3"]', '["c3", "c9"]'),
    "cases.jsonl": CASES,
  });
  assert.equal(error.message, "molabel.toml:4: held_out names c9, which is not a case");
});
