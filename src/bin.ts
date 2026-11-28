#!/usr/bin/env node
import { runCli } from "./cli.ts";

const result = await runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  progress: (line) => process.stderr.write(`${line}\n`),
});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
