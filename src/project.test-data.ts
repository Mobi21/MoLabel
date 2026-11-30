import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Runs `use` in a fresh folder holding `files`, then removes the folder. */
export async function withProject<T>(
  files: Record<string, string>,
  use: (directory: string) => T | Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "molabel-project-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, name)), { recursive: true });
      writeFileSync(join(directory, name), text);
    }
    return await use(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A config for tests. `run` is the argument list, written as TOML. */
export function configText(options: {
  readonly run: readonly string[];
  readonly stages?: readonly string[];
  readonly trials?: number;
  readonly timeout?: number;
  readonly concurrency?: number;
}): string {
  return [
    `run = ${JSON.stringify(options.run)}`,
    'cases = "cases.jsonl"',
    `stages = ${JSON.stringify(options.stages ?? ["answer"])}`,
    `trials = ${options.trials ?? 1}`,
    `timeout = ${options.timeout ?? 30}`,
    `concurrency = ${options.concurrency ?? 2}`,
    "",
    "[splits]",
    'test = "sealed"',
    "",
    "[variants.careful]",
    "carry = true",
    "",
    "[variants.sloppy]",
    "carry = false",
  ].join("\n");
}

export const SECRET_KEY = "planted-key-7f3a9c";

export const CASES_TEXT = [
  JSON.stringify({ id: "c1", input: "1 + 1", key: SECRET_KEY, family: "f", group: "g" }),
  JSON.stringify({ id: "c2", input: "2 + 2", key: "4", family: "f", group: "g" }),
  JSON.stringify({ id: "c3", input: "3 + 3", key: "6", split: "test" }),
].join("\n");
