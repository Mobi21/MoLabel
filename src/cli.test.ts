import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EXIT_OK, EXIT_USAGE, runCli } from "./cli.ts";

test("--version prints the package version", () => {
  const result = runCli(["--version"]);
  assert.equal(result.exitCode, EXIT_OK);
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(result.stdout, `${manifest.version}\n`);
  assert.equal(result.stderr, "");
});

test("an unknown argument is a usage error", () => {
  const result = runCli(["--nope"]);
  assert.equal(result.exitCode, EXIT_USAGE);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unknown argument --nope/);
});
