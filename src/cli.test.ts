import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT_OK, EXIT_USAGE, runCli } from "./cli.ts";

test("--version prints the package version", () => {
  const result = runCli(["--version"]);
  assert.equal(result.exitCode, EXIT_OK);
  assert.match(result.stdout, /^\d+\.\d+\.\d+\n$/);
  assert.equal(result.stderr, "");
});

test("an unknown argument is a usage error", () => {
  const result = runCli(["--nope"]);
  assert.equal(result.exitCode, EXIT_USAGE);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unknown argument --nope/);
});
