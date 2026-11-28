import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_BLOCKED, EXIT_OK, EXIT_USAGE, FLAGS, runCli, VALUE_FLAGS } from "./cli.ts";
import { withProject } from "./project.test-data.ts";

async function init(directory: string) {
  const text = await runCli(["init", "--json"], { cwd: directory });
  assert.equal(text.exitCode, EXIT_OK, text.stderr);
  return {
    result: JSON.parse(text.stdout),
    config: readFileSync(join(directory, "molabel.toml"), "utf8"),
  };
}

/** Every marked line carries its comment, and every commented line is a mark. */
function checkMarks(config: string, marks: { line: number; kind: string; key: string }[]): void {
  const lines = config.split("\n");
  for (const mark of marks) {
    const line = lines[mark.line - 1] ?? "";
    assert.ok(line.startsWith(`${mark.key} = `), line);
    assert.match(line, mark.kind === "guess" ? /# GUESS: \S/ : /# FILL IN: \S/);
  }
  const commented = lines
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => /^[a-z_]+ = .*# (GUESS|FILL IN):/.test(line));
  assert.deepEqual(
    commented.map(({ number }) => number),
    marks.map((mark) => mark.line),
  );
}

/** status names the line of the first placeholder. */
async function statusNamesPlaceholder(directory: string, line: number): Promise<void> {
  const status = await runCli(["status", "--json"], { cwd: directory });
  assert.equal(status.exitCode, EXIT_BLOCKED);
  const [blocker] = JSON.parse(status.stdout).blockers;
  assert.equal(blocker.kind, "config-error");
  assert.match(
    blocker.message,
    new RegExp(`molabel\\.toml:${line}: .* still holds a placeholder from molabel init: \\S`),
  );
}

test("init in a Node project guesses its package manager, entry point and cases", async () => {
  await withProject(
    {
      "package.json": JSON.stringify({ name: "bot", main: "src/bot.js" }),
      "pnpm-lock.yaml": "",
      "src/bot.js": "",
      "evals/cases.jsonl": '{"id":"a","input":"hi"}\n',
    },
    async (directory) => {
      const { result, config } = await init(directory);
      assert.deepEqual(result.wrote, ["molabel.toml"]);
      assert.equal(result.detected.language, "node");
      assert.equal(result.detected.packageManager, "pnpm");
      assert.equal(result.detected.entry, "src/bot.js");
      assert.equal(result.detected.cases, "evals/cases.jsonl");
      assert.match(
        config,
        /^run = \["node","\{project\}\/src\/bot\.js"\] {2}# GUESS: src\/bot\.js looked like the entry point/m,
      );
      assert.match(config, /^cases = "evals\/cases\.jsonl" {2}# GUESS:/m);
      assert.match(config, /^people = "none"$/m);
      checkMarks(config, result.marks);
      const first = result.marks.find((mark: { kind: string }) => mark.kind === "placeholder");
      await statusNamesPlaceholder(directory, first.line);
    },
  );
});

test("init in a Python project guesses python on its entry file", async () => {
  await withProject(
    { "pyproject.toml": "[project]\nname = 'x'\n", "uv.lock": "", "main.py": "" },
    async (directory) => {
      const { result, config } = await init(directory);
      assert.deepEqual(result.wrote, ["molabel.toml", "cases.jsonl"]);
      assert.equal(result.detected.language, "python");
      assert.equal(result.detected.packageManager, "uv");
      assert.match(config, /^run = \["python","\{project\}\/main\.py"\] {2}# GUESS:/m);
      assert.match(readFileSync(join(directory, "cases.jsonl"), "utf8"), /"id":"example-1"/);
      checkMarks(config, result.marks);
    },
  );
});

test("init in an empty folder writes placeholders, and status names the first line", async () => {
  await withProject({}, async (directory) => {
    const { result, config } = await init(directory);
    assert.equal(result.detected.language, "unknown");
    assert.equal(result.detected.entry, null);
    const run = result.marks.find((mark: { key: string }) => mark.key === "run");
    assert.equal(run.kind, "placeholder");
    assert.match(config, /^run = "TODO\(molabel\): the command, such as/m);
    checkMarks(config, result.marks);
    await statusNamesPlaceholder(directory, run.line);
    const text = await runCli(["status"], { cwd: directory });
    assert.match(
      text.stdout,
      new RegExp(`molabel\\.toml:${run.line}: run still holds a placeholder`),
    );
  });
});

test("init never overwrites a config or a starter cases file", async () => {
  await withProject({ "molabel.toml": "# mine\n" }, async (directory) => {
    const refused = await runCli(["init"], { cwd: directory });
    assert.equal(refused.exitCode, EXIT_USAGE);
    assert.match(refused.stderr, /molabel\.toml already exists here, so init wrote nothing/);
    assert.equal(readFileSync(join(directory, "molabel.toml"), "utf8"), "# mine\n");
  });
  await withProject({ "cases.jsonl": "" }, async (directory) => {
    // An empty cases.jsonl is still found as the cases file, and kept.
    const { result } = await init(directory);
    assert.deepEqual(result.wrote, ["molabel.toml"]);
    assert.equal(readFileSync(join(directory, "cases.jsonl"), "utf8"), "");
  });
});

test("init prints what it wrote and that status comes next", async () => {
  await withProject({}, async (directory) => {
    const text = await runCli(["init"], { cwd: directory });
    assert.match(text.stdout, /^Wrote molabel\.toml and cases\.jsonl\./);
    assert.match(text.stdout, /molabel\.toml:\d+ run: FILL IN:/);
    assert.match(text.stdout, /Next: molabel status\n$/);
  });
});

/** Every `molabel <command> --flag` in a document, from its code spans and code blocks. */
function commandsIn(markdown: string): { command: string; flags: string[]; text: string }[] {
  const code = [
    ...[...markdown.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].flatMap((match) =>
      (match[1] as string).split("\n"),
    ),
    ...[...markdown.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`\n]+)`/g)].map(
      (match) => match[1] as string,
    ),
  ];
  const found = [];
  for (const piece of code) {
    // In a command list, the description starts after two spaces.
    const usage = piece.split(/\s{2,}/)[0] as string;
    for (const match of usage.matchAll(
      /\bmolabel ([a-z-]+)((?: +(?:--[a-z-]+|<[^>]+>|[\w./~^-]+))*)/g,
    )) {
      const flags = (match[2] as string).split(/\s+/).filter((token) => token.startsWith("--"));
      found.push({ command: match[1] as string, flags, text: match[0] });
    }
  }
  return found;
}

for (const file of ["README.md", "skill/SKILL.md"]) {
  test(`every molabel command and flag in ${file} exists in the CLI`, () => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const used = commandsIn(text);
    assert.ok(used.length > 5, `found ${used.length} commands`);
    for (const { command, flags, text: shown } of used) {
      if (command.startsWith("--")) {
        continue;
      }
      const allowed = FLAGS[command];
      assert.ok(allowed !== undefined, `${file}: ${shown}: there is no command ${command}`);
      for (const flag of flags) {
        const ok = allowed.has(flag) || (VALUE_FLAGS[command] ?? []).includes(flag);
        assert.ok(ok, `${file}: ${shown}: ${command} takes no ${flag}`);
      }
    }
  });
}

test("the docs test catches a command or a flag that does not exist", () => {
  const bad = commandsIn("Run `molabel launch` and `molabel run --fast`.");
  assert.deepEqual(
    bad.map((entry) => [entry.command, entry.flags]),
    [
      ["launch", []],
      ["run", ["--fast"]],
    ],
  );
  assert.equal(FLAGS.launch, undefined);
  assert.equal(FLAGS.run?.has("--fast"), false);
});
