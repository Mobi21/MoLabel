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
  "concurrency = 4",
  "",
  "[variants.careful]",
  "carry = true",
  "",
  "[variants.sloppy]",
  "carry = false",
  "",
  "[splits]",
  'test = "sealed"',
].join("\n");

const CASES = [
  '{"id": "c1", "input": "1 + 1", "key": "2"}',
  '{"id": "c2", "input": "2 + 2", "family": "f", "group": "g"}',
  "",
  '{"id": "c3", "input": "3 + 3", "key": "6", "family": "f", "group": "g"}',
  '{"id": "c4", "input": "4 + 4", "split": "test"}',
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
    records.map((record) => [record.id, record.family, record.group, record.split]),
    [
      ["c1", "c1", "c1", undefined],
      ["c2", "f", "g", undefined],
      ["c3", "f", "g", undefined],
    ],
  );
  assert.equal(records[0]?.input, hashText("1 + 1"));
  assert.equal(records[0]?.key, hashText("2"));
  assert.equal(records[1]?.key, null);
  // The practice split is loaded; every split counts toward the evaluation settings.
  assert.deepEqual(config.evaluation.cases, config.allCases.map((entry) => entry.key).sort());
  assert.equal(config.allCases.length, 4);
});

test("a bad setting is refused at its line", () => {
  const error = refusal({
    "molabel.toml": CONFIG.replace('stages = ["answer"]', 'stages = ["answer"]\ntrials = 0'),
    "cases.jsonl": CASES,
  });
  assert.equal(error.message, "molabel.toml:4: trials must be a whole number of at least 1");
});

test("an unknown setting is refused at its line", () => {
  const error = refusal({ "molabel.toml": `${CONFIG}\n`.replace("concurrency", "hold_out") });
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

test("a keys file must name cases that exist", () => {
  const error = refusal({
    "molabel.toml": CONFIG.replace("concurrency = 4", 'keys = "keys.jsonl"'),
    "cases.jsonl": CASES,
    "keys.jsonl": '{"id": "c9", "key": "9"}',
  });
  assert.equal(error.message, "keys.jsonl:1: names case c9, which the cases file does not have");
});

const CHECKS = [
  "",
  "[checks.correct]",
  'stage = "answer"',
  'type = "equals"',
  "key = true",
  "",
  "[claims.careful-wins]",
  'text = "Careful is right more often"',
  'measure = "correct"',
  'left = "careful"',
  'right = "sloppy"',
].join("\n");

test("checks and claims load with their defaults", () => {
  const config = inProject({ "molabel.toml": CONFIG + CHECKS, "cases.jsonl": CASES }, loadConfig);
  assert.deepEqual(
    config.checks.map((check) => [check.name, check.stage, check.test]),
    [["correct", "answer", { type: "equals", key: true, value: null }]],
  );
  assert.deepEqual(config.evaluation.checks, [config.checks[0]?.key]);
  const [claim] = config.claims;
  assert.deepEqual(
    [claim?.name, claim?.record.measure, claim?.record.improveBy, claim?.record.regressBy],
    ["careful-wins", "correct", 0, 0],
  );
  assert.equal(claim?.record.claimsFile, config.claimsFile);
});

test("a bad check is refused at its line", () => {
  const cases = { "cases.jsonl": CASES };
  const refused = (from: string, to: string): string =>
    refusal({ "molabel.toml": (CONFIG + CHECKS).replace(from, to), ...cases }).message;
  assert.equal(
    refused('stage = "answer"', 'stage = "notes"'),
    'molabel.toml:15: checks.correct.stage must name a declared stage, "*" or a list of declared stages',
  );
  assert.equal(
    refused('type = "equals"', 'type = "regex"'),
    'molabel.toml:16: checks.correct.type must be "contains", "equals", "json" or "command"',
  );
  assert.equal(
    refused("key = true", 'value = "2"\nkey = true'),
    "molabel.toml:14: checks.correct needs exactly one of key = true or value",
  );
  assert.equal(
    refused("key = true", 'fields = ["a"]'),
    "molabel.toml:17: fields does not apply to a equals check",
  );
  assert.equal(
    refused('type = "equals"', 'type = "command"'),
    "molabel.toml:14: checks.correct needs a command",
  );
});

test("a bad claim is refused at its line", () => {
  const refused = (from: string, to: string): string =>
    refusal({ "molabel.toml": (CONFIG + CHECKS).replace(from, to), "cases.jsonl": CASES }).message;
  assert.equal(
    refused('measure = "correct"', 'measure = "speed"'),
    "molabel.toml:21: measure speed is not a check",
  );
  assert.equal(
    refused('right = "sloppy"', 'right = "careful"'),
    "molabel.toml:23: a claim compares two different variants",
  );
  assert.equal(
    refused('right = "sloppy"', 'right = "sloppy"\nimprove_by = 2'),
    "molabel.toml:24: improve_by must be a share from 0 to 1",
  );
});

test("the claims hash ignores comments and table order, and follows the claims", () => {
  const load = (text: string) =>
    inProject({ "molabel.toml": text, "cases.jsonl": CASES }, loadConfig).claimsFile;
  const hash = load(CONFIG + CHECKS);
  assert.equal(load(`# notes\n${CONFIG}${CHECKS}`), hash);
  assert.notEqual(load((CONFIG + CHECKS).replace("more often", "always")), hash);
  assert.notEqual(load(CONFIG + CHECKS.replace(/\n\[claims[\s\S]*/, "")), hash);
});

test("inputs, setup and link are read, and variants may be left out", () => {
  const text = [
    'run = ["node", "{project}/agent.mjs"]',
    'cases = "cases.jsonl"',
    'stages = ["answer"]',
    'inputs = [".env", "data/local"]',
    'setup = ["node", "{project}/install.mjs"]',
    'link = ["node_modules", ".venv", "..cache", "a/..b"]',
    "[splits]",
    'test = "sealed"',
  ].join("\n");
  const config = inProject({ "molabel.toml": text, "cases.jsonl": CASES }, loadConfig);
  assert.deepEqual(config.inputs, [".env", "data/local"]);
  assert.deepEqual(config.setup, ["node", "{project}/install.mjs"]);
  // A name that only begins with two dots is a name, not a step up.
  assert.deepEqual(config.link, ["node_modules", ".venv", "..cache", "a/..b"]);
  assert.deepEqual(config.variants, []);
  const plain = inProject({ "molabel.toml": CONFIG, "cases.jsonl": CASES }, loadConfig);
  assert.deepEqual([plain.inputs, plain.setup, plain.link], [[], null, []]);
});

test("a path outside the project, or in the store folder, is refused", () => {
  for (const [line, detail] of [
    ['link = ["../node_modules"]', "each must be a path inside the project folder"],
    ['link = [".."]', "each must be a path inside the project folder"],
    ['link = ["a/../b"]', "each must be a path inside the project folder"],
    ['inputs = ["/etc/passwd"]', "each must be a path inside the project folder"],
    ['inputs = ["C:/secret"]', "each must be a path inside the project folder"],
    ['inputs = [".molabel/store.db"]', ".molabel is molabel's own folder"],
    // Windows reads "\" as a separator, so these climb out there.
    ['link = ["sub\\\\..\\\\..\\\\outside"]', "each must be a path inside the project folder"],
    ['link = ["..\\\\node_modules"]', "each must be a path inside the project folder"],
    ['inputs = ["\\\\\\\\server\\\\share"]', "each must be a path inside the project folder"],
    ['inputs = ["C:secret"]', "each must be a path inside the project folder"],
    ['link = ["."]', "each must be a path inside the project folder"],
    ['link = ["./"]', "each must be a path inside the project folder"],
    ['link = [""]', "each must be a path inside the project folder"],
    ['link = ["a/.../b"]', "each must be a path inside the project folder"],
    ['link = [".git"]', "a .git folder belongs to git"],
    ['inputs = [".git/config"]', "a .git folder belongs to git"],
    ['link = ["./.GIT."]', "a .git folder belongs to git"],
    ['link = ["vendor/lib/.git"]', "a .git folder belongs to git"],
    ['link = [".molabel\\\\worktrees"]', ".molabel is molabel's own folder"],
    ['link = ["./.Molabel"]', ".molabel is molabel's own folder"],
    ["setup = []", "setup must name a command"],
  ] as const) {
    const error = refusal({ "molabel.toml": `${line}\n${CONFIG}`, "cases.jsonl": CASES });
    assert.equal(error.line, 1, line);
    assert.ok(error.message.includes(detail), `${line}: ${error.message}`);
  }
});
