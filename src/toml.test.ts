import assert from "node:assert/strict";
import { test } from "node:test";
import { LineError, parseToml, type TomlTable } from "./toml.ts";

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

test("names that objects inherit are ordinary names", () => {
  const { root, lines } = parseToml(
    [
      "constructor = 1",
      "valueOf = 'x'",
      "[__proto__]",
      "polluted = true",
      "[toString.sub]",
      "[variants.__proto__]",
      "__proto__ = [2]",
    ].join("\n"),
    "molabel.toml",
  );
  assert.equal(({} as Record<string, unknown>).polluted, undefined, "shared object state changed");
  assert.equal(Object.getPrototypeOf(root), Object.prototype);
  assert.deepEqual(Object.keys(root), [
    "constructor",
    "valueOf",
    "__proto__",
    "toString",
    "variants",
  ]);
  assert.equal(root.constructor, 1);
  assert.equal(root.valueOf, "x");
  assert.deepEqual(Object.getOwnPropertyDescriptor(root, "__proto__")?.value, { polluted: true });
  assert.deepEqual(root.toString, { sub: {} });
  const variants = root.variants as TomlTable;
  const table = Object.getOwnPropertyDescriptor(variants, "__proto__")?.value;
  assert.deepEqual(Object.getOwnPropertyDescriptor(table, "__proto__")?.value, [2]);
  assert.equal(lines.get("variants.__proto__.__proto__"), 7);
});

test("a table or key that names an inherited property and repeats is refused at its line", () => {
  assert.equal(errorOf("[toString]\n[toString]\n").line, 2);
  assert.equal(errorOf("__proto__ = 1\n__proto__ = 2\n").line, 2);
  assert.equal(errorOf("[__proto__]\n[__proto__]\n").line, 2);
});

test("an integer outside the safe range is refused with its line", () => {
  const error = errorOf("a = 1\nb = 9007199254740993\n");
  assert.equal(error.line, 2);
  assert.match(error.message, /9007199254740993 is outside the safe integer range/);
  assert.equal(errorOf("c = -9007199254740992").line, 1);
  assert.equal(parseToml("d = 9007199254740991", "molabel.toml").root.d, 9007199254740991);
});

test("a number that is not finite is refused with its line", () => {
  const error = errorOf("a = 1\n\nb = 1e999\n");
  assert.equal(error.line, 3);
  assert.match(error.message, /1e999 is not a finite number/);
  assert.equal(errorOf("c = -1e400").line, 1);
});
