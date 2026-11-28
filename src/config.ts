import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CaseRecord,
  type EvaluationSettings,
  type Hash,
  hashText,
  type Json,
  keyOf,
  RECORD_VERSION,
  type VariantRecord,
} from "./records.ts";
import { LineError, parseToml, type TomlTable, type TomlValue } from "./toml.ts";

export const CONFIG_FILE = "molabel.toml";

/** Replaced in the run command by the project folder, so the command finds its files. */
export const PROJECT_PLACEHOLDER = "{project}";

const DEFAULT_TRIALS = 1;
const DEFAULT_TIMEOUT_S = 300;
const DEFAULT_CONCURRENCY = 4;
const STAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const TOP_LEVEL_KEYS = new Set([
  "run",
  "cases",
  "stages",
  "trials",
  "timeout",
  "concurrency",
  "held_out",
  "variants",
]);
const CASE_FIELDS = new Set(["id", "input", "key", "family", "group", "heldOut"]);

export interface Variant {
  readonly name: string;
  readonly record: VariantRecord;
  readonly key: Hash;
}

export interface Case {
  readonly record: CaseRecord;
  /** keyOf(record). Plan slots and trials point at this, not at the id. */
  readonly key: Hash;
  readonly input: string;
  /** The expected answer. Never given to the run command. */
  readonly expected: string | null;
}

export interface Config {
  /** The command that runs one case, as an argument list. Started without a shell. */
  readonly run: readonly string[];
  readonly stages: readonly string[];
  /** Repeats of each case per variant. */
  readonly trials: number;
  readonly timeoutMs: number;
  readonly concurrency: number;
  readonly variants: readonly Variant[];
  readonly cases: readonly Case[];
  readonly evaluation: EvaluationSettings;
}

function line(lines: ReadonlyMap<string, number>, path: string): number | null {
  return lines.get(path) ?? null;
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && !Array.isArray(value);
}

function stringList(value: TomlValue, fail: (detail: string) => never, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    fail(`${name} must be a list of strings`);
  }
  return value as string[];
}

function positiveInteger(
  value: TomlValue | undefined,
  fallback: number,
  fail: (detail: string) => never,
  name: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fail(`${name} must be a whole number of at least 1`);
  }
  return value;
}

/**
 * Reads `cases` as JSON Lines: one object per line with `id` and `input`, and optionally
 * `key`, `family`, `group` and `heldOut`. Family defaults to the id and group to the
 * family. A family in two groups is refused.
 */
export function parseCases(text: string, file: string, heldOutIds: ReadonlySet<string>): Case[] {
  const cases: Case[] = [];
  const idLines = new Map<string, number>();
  const familyGroups = new Map<string, { group: string; line: number }>();
  for (const [index, raw] of text.split("\n").entries()) {
    const lineNumber = index + 1;
    const fail = (detail: string): never => {
      throw new LineError(file, lineNumber, detail);
    };
    if (raw.trim() === "") {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      fail(`not valid JSON: ${(error as Error).message}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      fail("a case must be a JSON object");
    }
    const fields = parsed as Record<string, unknown>;
    for (const field of Object.keys(fields)) {
      if (!CASE_FIELDS.has(field)) {
        fail(`unknown field ${field}`);
      }
    }
    const text = (field: string, required: boolean): string | undefined => {
      const value = fields[field];
      if (value === undefined && !required) {
        return undefined;
      }
      if (typeof value !== "string" || value === "") {
        fail(`${field} must be a non-empty string`);
      }
      return value as string;
    };
    const id = text("id", true) as string;
    const input = text("input", true) as string;
    const expected = text("key", false) ?? null;
    const family = text("family", false) ?? id;
    const group = text("group", false) ?? family;
    if (fields.heldOut !== undefined && typeof fields.heldOut !== "boolean") {
      fail("heldOut must be true or false");
    }
    const earlier = idLines.get(id);
    if (earlier !== undefined) {
      fail(`case ${id} is already defined on line ${earlier}`);
    }
    idLines.set(id, lineNumber);
    const known = familyGroups.get(family);
    if (known === undefined) {
      familyGroups.set(family, { group, line: lineNumber });
    } else if (known.group !== group) {
      fail(
        `family ${family} is in group ${group} here and in group ${known.group} on line ${known.line}; a family belongs to one group`,
      );
    }
    const record: CaseRecord = {
      v: RECORD_VERSION,
      kind: "case",
      id,
      family,
      group,
      heldOut: fields.heldOut === true || heldOutIds.has(id),
      input: hashText(input),
      key: expected === null ? null : hashText(expected),
    };
    cases.push({ record, key: keyOf(record), input, expected });
  }
  return cases;
}

/** Reads `molabel.toml` and the cases it names from a project folder. */
export function loadConfig(project: string): Config {
  const file = CONFIG_FILE;
  let text: string;
  try {
    text = readFileSync(join(project, file), "utf8");
  } catch {
    throw new LineError(file, null, `not found in ${project}`);
  }
  const { root, lines } = parseToml(text, file);
  function fail(path: string, detail: string): never {
    throw new LineError(file, line(lines, path), detail);
  }
  const failAt =
    (path: string) =>
    (detail: string): never =>
      fail(path, detail);
  for (const key of Object.keys(root)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      fail(key, `unknown setting ${key}`);
    }
  }
  const required = (key: string): TomlValue => {
    const value = root[key];
    if (value === undefined) {
      throw new LineError(file, null, `${key} is missing`);
    }
    return value;
  };

  const run = stringList(required("run"), failAt("run"), "run");
  if (run.length === 0 || run[0] === "") {
    fail("run", "run must name a command");
  }

  const stages = stringList(required("stages"), failAt("stages"), "stages");
  if (stages.length === 0) {
    fail("stages", "stages must name at least one stage");
  }
  const lowered = new Set<string>();
  for (const stage of stages) {
    if (!STAGE_NAME.test(stage)) {
      fail(
        "stages",
        `stage ${JSON.stringify(stage)} must start with a letter or digit and use only letters, digits, ".", "_" and "-"`,
      );
    }
    if (lowered.has(stage.toLowerCase())) {
      fail("stages", `stage ${stage} is declared twice`);
    }
    lowered.add(stage.toLowerCase());
  }

  const trials = positiveInteger(root.trials, DEFAULT_TRIALS, failAt("trials"), "trials");
  const concurrency = positiveInteger(
    root.concurrency,
    DEFAULT_CONCURRENCY,
    failAt("concurrency"),
    "concurrency",
  );
  const timeout = root.timeout ?? DEFAULT_TIMEOUT_S;
  if (typeof timeout !== "number" || !(timeout > 0) || !Number.isFinite(timeout)) {
    fail("timeout", "timeout must be a number of seconds above 0");
  }

  const variantsTable = required("variants");
  if (!isTable(variantsTable) || Object.keys(variantsTable).length === 0) {
    fail("variants", "variants must have at least one [variants.<name>] table");
  }
  const variants: Variant[] = [];
  const bySettings = new Map<Hash, string>();
  for (const [name, settings] of Object.entries(variantsTable)) {
    const path = `variants.${name}`;
    if (!isTable(settings)) {
      fail(path, `variants.${name} must be a [variants.${name}] table of settings`);
    }
    const record: VariantRecord = {
      v: RECORD_VERSION,
      kind: "variant",
      name,
      settings: settings as Json,
      tree: null,
    };
    const key = keyOf(record);
    const same = bySettings.get(key);
    if (same !== undefined) {
      fail(path, `variant ${name} has the same settings as ${same}`);
    }
    bySettings.set(key, name);
    variants.push({ name, record, key });
  }

  const heldOutValue = root.held_out ?? [];
  const heldOutIds = new Set(stringList(heldOutValue, failAt("held_out"), "held_out"));

  const casesValue = required("cases");
  if (typeof casesValue !== "string" || casesValue === "") {
    fail("cases", "cases must be the path of a .jsonl file");
  }
  const casesFile = casesValue as string;
  let casesText: string;
  try {
    casesText = readFileSync(join(project, casesFile), "utf8");
  } catch {
    fail("cases", `cannot read the cases file ${casesFile}`);
  }
  const cases = parseCases(casesText, casesFile, heldOutIds);
  if (cases.length === 0) {
    fail("cases", `${casesFile} holds no cases`);
  }
  const ids = new Set(cases.map((entry) => entry.record.id));
  for (const id of heldOutIds) {
    if (!ids.has(id)) {
      fail("held_out", `held_out names ${id}, which is not a case`);
    }
  }

  return {
    run,
    stages,
    trials,
    timeoutMs: Math.round(timeout * 1000),
    concurrency,
    variants,
    cases,
    evaluation: {
      run,
      stages,
      cases: cases.map((entry) => entry.key).sort(),
      checks: [],
    },
  };
}
