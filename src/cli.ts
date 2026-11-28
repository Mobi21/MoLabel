#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const EXIT_OK = 0;
export const EXIT_USAGE = 64;

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE = "Usage: molabel [--version] [--help]\n";

function packageVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return manifest.version;
}

export function runCli(argv: readonly string[]): CliResult {
  const [first] = argv;
  if (first === "--version" || first === "-V") {
    return { exitCode: EXIT_OK, stdout: `${packageVersion()}\n`, stderr: "" };
  }
  if (first === undefined || first === "--help" || first === "-h") {
    return { exitCode: EXIT_OK, stdout: USAGE, stderr: "" };
  }
  return {
    exitCode: EXIT_USAGE,
    stdout: "",
    stderr: `molabel: unknown argument ${first}\n${USAGE}`,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = runCli(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
