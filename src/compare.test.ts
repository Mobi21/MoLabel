import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { EXIT_OK, EXIT_USAGE, runCli } from "./cli.ts";
import { KNOWN_TEXT, markerScript, reply } from "./judge.test-data.ts";
import { projectWorktrees, WORKTREES_ENV } from "./worktrees.ts";

// Every worktree these tests make goes here, never to the user's cache.
const HOME = mkdtempSync(join(tmpdir(), "molabel-compare-home-"));
process.env[WORKTREES_ENV] = HOME;
after(() => rmSync(HOME, { recursive: true, force: true }));

const CONFIG = [
  `run = [${JSON.stringify(process.execPath)}, "{project}/agent.mjs"]`,
  'cases = "cases.jsonl"',
  'stages = ["answer"]',
  "",
  "[variants.careful]",
  "carry = true",
  "",
  "[checks.ok]",
  'stage = "answer"',
  'type = "equals"',
  'value = "1"',
].join("\n");

const AGENT = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), "1");
`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@molabel.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** A committed project in `<box>/project`; everything a test makes stays in `box`. */
async function withCommitted<T>(use: (box: string, project: string) => Promise<T>): Promise<T> {
  const box = mkdtempSync(join(tmpdir(), "molabel sandbox "));
  try {
    const project = join(box, "project");
    mkdirSync(project);
    writeFileSync(join(project, "molabel.toml"), CONFIG);
    writeFileSync(join(project, "cases.jsonl"), '{"id":"c1","input":"1"}\n');
    writeFileSync(join(project, "agent.mjs"), AGENT);
    git(project, "init", "-q");
    git(project, "config", "commit.gpgsign", "false");
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "one");
    return await use(box, project);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

// Finding 6. Before the fix, `compare --json` printed the prose line here.
test("compare --json on identical trees prints JSON naming both trees and no trials", async () => {
  await withCommitted(async (_box, project) => {
    const result = await runCli(["compare", "HEAD", "--json"], { cwd: project });
    assert.equal(result.exitCode, EXIT_OK, result.stderr);
    const facts = JSON.parse(result.stdout);
    // Both trees leave out molabel.toml and the cases file, so they are equal to each other,
    // not to HEAD's whole tree.
    assert.equal(facts.trees.working, facts.trees.ref);
    assert.equal(facts.identical, true);
    assert.deepEqual(facts.ran, { working: 0, ref: 0 });
    const text = await runCli(["compare", "HEAD"], { cwd: project });
    assert.match(text.stdout, /same files as HEAD, so there is nothing to compare/);
  });
});

// Finding 5. Before the fix, the edit inside the submodule did not change the tree, so
// compare HEAD said there was nothing to compare and the changed code never ran.
test("compare refuses a repository with an initialized submodule or a nested repository", async () => {
  await withCommitted(async (box, project) => {
    const origin = join(box, "tool origin");
    mkdirSync(origin);
    git(origin, "init", "-q");
    writeFileSync(join(origin, "tool.mjs"), "1;\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "tool");
    git(
      project,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      pathToFileURL(origin).href,
      "tool",
    );
    git(project, "commit", "-q", "-m", "add the tool");
    writeFileSync(join(project, "tool", "tool.mjs"), "an edit inside the submodule;\n");

    const refused = await runCli(["compare", "HEAD"], { cwd: project });
    assert.equal(refused.exitCode, EXIT_USAGE);
    assert.match(
      refused.stderr,
      /initialized submodules \(tool\), which molabel does not support yet/,
    );
    assert.equal(existsSync(projectWorktrees(HOME, project)), false, "no worktree was made");

    // run goes on, without a tree, and says why.
    const run = await runCli(["run"], { cwd: project });
    assert.equal(run.exitCode, EXIT_OK, run.stderr);
    assert.match(run.stdout, /initialized submodules \(tool\).*do not make stored trials stale/);
    assert.equal(JSON.parse((await runCli(["run", "--json"], { cwd: project })).stdout).tree, null);

    // A repository inside the project that is not a submodule hides edits the same way.
    git(project, "submodule", "deinit", "-q", "--force", "tool");
    assert.doesNotMatch((await runCli(["run"], { cwd: project })).stdout, /submodules/);
    const nested = join(project, "nested");
    mkdirSync(nested);
    git(nested, "init", "-q");
    writeFileSync(join(nested, "code.mjs"), "1;\n");
    git(nested, "add", "-A");
    git(nested, "commit", "-q", "-m", "nested");
    const again = await runCli(["compare", "HEAD"], { cwd: project });
    assert.equal(again.exitCode, EXIT_USAGE);
    assert.match(again.stderr, /initialized submodules \(nested\)/);
  });
});

test("clean removes the worktree compare made and names a folder it did not make", async () => {
  await withCommitted(async (_box, project) => {
    writeFileSync(join(project, "agent.mjs"), `${AGENT}// an edit\n`);
    const compared = await runCli(["compare", "HEAD", "--json"], { cwd: project });
    const folder = JSON.parse(compared.stdout).worktree.folder as string;
    assert.ok(folder.startsWith(HOME), folder);
    const unknown = join(projectWorktrees(HOME, project), "not molabel's");
    mkdirSync(unknown);
    writeFileSync(join(unknown, "sentinel"), "keep me");
    const cleaned = await runCli(["clean"], { cwd: project });
    assert.equal(cleaned.exitCode, EXIT_OK);
    assert.match(cleaned.stdout, /^Removed 1 worktree: .+\. The store is unchanged\.$/m);
    assert.match(
      cleaned.stdout,
      /Left alone:\n {2}.+not molabel's: molabel has no record of making it/,
    );
    assert.deepEqual(readdirSync(unknown), ["sentinel"]);
  });
});

test("a grading edit reruns no trial, unless inputs lists the file; a source edit reruns", async () => {
  await withCommitted(async (_box, project) => {
    const status = async () => (await runCli(["run"], { cwd: project })).stdout;
    await runCli(["run", "--go"], { cwd: project });
    assert.match(await status(), /1 done, 0 to run/);
    writeFileSync(join(project, "molabel.toml"), `${CONFIG}\n# a grading edit\n`);
    assert.match(await status(), /1 done, 0 to run/);
    // A run command that reads molabel.toml lists it in inputs, and then an edit to it counts.
    writeFileSync(join(project, "molabel.toml"), `inputs = ["molabel.toml"]\n${CONFIG}`);
    await runCli(["run", "--go"], { cwd: project });
    assert.match(await status(), /1 done, 0 to run/);
    writeFileSync(join(project, "molabel.toml"), `inputs = ["molabel.toml"]\n${CONFIG}\n# edit\n`);
    assert.match(await status(), /0 done, 1 to run/);
    writeFileSync(join(project, "agent.mjs"), `${AGENT}// edited\n`);
    assert.match(await status(), /0 done, 1 to run/);
  });
});

test("a cases file outside the repository does not stop run or compare", async () => {
  await withCommitted(async (box, project) => {
    writeFileSync(join(box, "cases.jsonl"), '{"id":"c1","input":"1"}\n');
    writeFileSync(
      join(project, "molabel.toml"),
      CONFIG.replace('"cases.jsonl"', '"../cases.jsonl"'),
    );
    git(project, "commit", "-qam", "cases outside");
    const ran = await runCli(["run", "--go"], { cwd: project });
    assert.equal(ran.exitCode, EXIT_OK, ran.stderr);
    const compared = await runCli(["compare", "HEAD", "--json"], { cwd: project });
    assert.equal(compared.exitCode, EXIT_OK, compared.stderr);
    assert.equal(JSON.parse(compared.stdout).identical, true);
  });
});

test("compare against a ref whose molabel.toml differs hashes its tree", async () => {
  await withCommitted(async (_box, project) => {
    writeFileSync(join(project, "molabel.toml"), `${CONFIG}\n# a grading edit\n`);
    git(project, "commit", "-qam", "two");
    const compared = await runCli(["compare", "HEAD~1", "--json"], { cwd: project });
    assert.equal(compared.exitCode, EXIT_OK, compared.stderr);
    // Only molabel.toml differs, and both trees leave it out.
    assert.equal(JSON.parse(compared.stdout).identical, true);
  });
});

test("a folder in inputs keeps the cases file under it, so a clean checkout matches HEAD", async () => {
  await withCommitted(async (_box, project) => {
    mkdirSync(join(project, "fixtures"));
    writeFileSync(join(project, "fixtures", "cases.jsonl"), '{"id":"c1","input":"1"}\n');
    writeFileSync(
      join(project, "molabel.toml"),
      `inputs = ["fixtures"]\n${CONFIG.replace('"cases.jsonl"', '"fixtures/cases.jsonl"')}`,
    );
    git(project, "add", "-A");
    git(project, "commit", "-qm", "cases in an input folder");
    const compared = await runCli(["compare", "HEAD", "--json"], { cwd: project });
    assert.equal(compared.exitCode, EXIT_OK, compared.stderr);
    assert.equal(JSON.parse(compared.stdout).identical, true);
  });
});

test("compare decides primary claims when the second judge hits its limit", async () => {
  await withCommitted(async (_box, project) => {
    const judged = (name: string, route: string) =>
      `[checks.${name}]\nby="judge"\nstage="answer"\nroute="${route}"\nquestion="${name}?"\nknown="known.jsonl"\n`;
    const config =
      CONFIG +
      '\n[routes.one]\ntype="fake"\nscript="one.json"\n[routes.two]\ntype="fake"\nscript="two.json"\n' +
      judged("first", "one") +
      'agrees_with="second"\n' +
      judged("second", "two");
    writeFileSync(join(project, "molabel.toml"), config);
    writeFileSync(join(project, "known.jsonl"), KNOWN_TEXT);
    writeFileSync(join(project, "one.json"), JSON.stringify(markerScript({ text: reply("yes") })));
    writeFileSync(
      join(project, "two.json"),
      JSON.stringify(markerScript({ limit: "secondary budget" })),
    );
    writeFileSync(join(project, "agent.mjs"), `${AGENT}\n`);
    assert.equal((await runCli(["calibrate"], { cwd: project })).exitCode, 0);
    const run = await runCli(["compare", "HEAD", "--json"], { cwd: project });
    assert.equal(run.exitCode, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.deepEqual(
      result.report.claims.list.map((entry: { name: string }) => entry.name),
      ["ok", "first"],
    );
    assert.equal(result.grade.secondJudgeLimits[0].check, "second");
  });
});

test("assigning a tracked calibration file to a judge preserves the saved plan", async () => {
  await withCommitted(async (_box, project) => {
    const primary = `${CONFIG}\n[variants.other]\ncarry=false\n[claims.claim]\ntext="ok"\nmeasure="ok"\nleft="careful"\nright="other"\n[routes.fake]\ntype="fake"\nscript="fake.json"\n[checks.first]\nby="judge"\nstage="answer"\nquestion="first?"\nroute="fake"\ncontext=true\nknown="primary.jsonl"`;
    writeFileSync(join(project, "molabel.toml"), primary);
    const knownWith = (field: { context: string } | { context_file: string }) =>
      KNOWN_TEXT.split("\n")
        .map((row) => JSON.stringify({ ...JSON.parse(row), ...field }))
        .join("\n");
    writeFileSync(join(project, "primary.jsonl"), knownWith({ context: "primary reference" }));
    writeFileSync(join(project, "fake.json"), JSON.stringify(markerScript()));
    writeFileSync(join(project, "material.txt"), "reference");
    const known = knownWith({ context_file: "material.txt" });
    writeFileSync(join(project, "extra.data"), known);
    git(project, "add", "-A");
    git(project, "commit", "-qm", "fixtures");
    const cli = (...args: string[]) => runCli(args, { cwd: project });
    const earlier = JSON.parse((await cli("run", "--go", "--json")).stdout);
    writeFileSync(join(project, "material.txt"), "reference in the most recently saved run");
    const stored = JSON.parse((await cli("run", "--go", "--json")).stdout);
    assert.notEqual(stored.tree, earlier.tree);
    await cli("grade");
    assert.equal((await cli("gate", "--strict")).exitCode, 0);
    const paired = `${primary}\nagrees_with="second"\n[checks.second]\nby="judge"\nstage="answer"\nroute="fake"\nquestion="second?"\ncontext=true\nknown="extra.data"`;
    writeFileSync(join(project, "molabel.toml"), paired);
    const current = async () => JSON.parse((await cli("run", "--json")).stdout);
    assert.equal((await current()).tree, stored.tree);
    assert.equal((await current()).plan, stored.plan);
    assert.equal((await cli("gate", "--strict")).exitCode, 0);
    writeFileSync(join(project, "material.txt"), "updated reference");
    writeFileSync(join(project, "extra.data"), `${known}\n${known}`);
    assert.equal((await current()).tree, stored.tree);
    for (const input of ["material.txt", "extra.data"]) {
      writeFileSync(join(project, "molabel.toml"), `inputs=["${input}"]\n${paired}`);
      assert.notEqual((await current()).tree, stored.tree);
    }
    writeFileSync(join(project, "molabel.toml"), paired);
    writeFileSync(join(project, "agent.mjs"), `${AGENT}\n// changed implementation`);
    assert.notEqual((await current()).tree, stored.tree);
  });
});
