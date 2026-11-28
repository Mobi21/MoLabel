import assert from "node:assert/strict";
import { test } from "node:test";
import { LineError, parseToml } from "./toml.ts";

function errorOf(text: string): LineError {
  try {
    parseToml(text, "molabel.toml");
  } catch (error) {
    assert.ok(error instanceof LineError);
    return error;
  }
  assert.fail("expected the text to be refused");
}

test("reads the values a config uses", () => {
  const { root } = parseToml(
    [
      "# a comment",
      'run = ["node", "{project}/agent.mjs"] # trailing comment',
      "cases = 'cases.jsonl'",
      "trials = 3",
      "timeout = 1.5",
      "",
      "[variants.careful]",
      "carry = true",
      'name = "tab\\there \\u00e9"',
      "list = [",
      "  1, # one",
      "  2,",
      "]",
      "",
      '[variants."with space"]',
    ].join("\r\n"),
    "molabel.toml",
  );
  assert.deepEqual(root, {
    run: ["node", "{project}/agent.mjs"],
    cases: "cases.jsonl",
    trials: 3,
    timeout: 1.5,
    variants: {
      careful: { carry: true, name: "tab\there é", list: [1, 2] },
      "with space": {},
    },
  });
});

test("records the line each key is on", () => {
  const { lines } = parseToml('run = ["x"]\n\n[variants.a]\nk = 1\n', "molabel.toml");
  assert.equal(lines.get("run"), 1);
  assert.equal(lines.get("variants.a"), 3);
  assert.equal(lines.get("variants.a.k"), 4);
});

test("an error names the file and line", () => {
  const error = errorOf('run = ["x"]\n\ncases = nope\n');
  assert.equal(error.line, 3);
  assert.equal(error.message, "molabel.toml:3: unsupported value nope");
});

test("a key defined twice is refused at its second line", () => {
  assert.equal(errorOf("a = 1\nb = 2\na = 3\n").line, 3);
  assert.equal(errorOf("[t]\n[u]\n[t]\n").line, 3);
});

test("unsupported forms are refused, not misread", () => {
  assert.match(errorOf("a = { b = 1 }").message, /inline tables/);
  assert.match(errorOf('a = """x"""').message, /multi-line/);
  assert.match(errorOf("a.b = 1").message, /dotted keys/);
  assert.match(errorOf("[[t]]").message, /arrays of tables/);
  assert.match(errorOf('a = "open').message, /unterminated/);
  assert.match(errorOf("a = 1 2").message, /after the value/);
  assert.match(errorOf("a = [1 2]").message, /expected , or \]/);
});
