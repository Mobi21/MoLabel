#!/usr/bin/env node
import { runCli } from "./cli.ts";

// The first Ctrl+C ends every running command and its children, then exits. The handler is
// removed once it runs, so a second Ctrl+C exits at once.
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());

const result = await runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  stop: stop.signal,
  progress: (line) => process.stderr.write(`${line}\n`),
});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
