import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, win32 } from "node:path";
import {
  CONTEXT_NOTE,
  JUDGE_CODE_VERSION,
  PART_NOTE,
  PROMPT_TEMPLATE,
  QUOTE_PROMPT,
} from "./judge-prompt.ts";
import {
  type CaseRecord,
  type CheckRecord,
  type ClaimRecord,
  canonicalJson,
  type EvaluationSettings,
  type GraderRecord,
  type Hash,
  hashJson,
  hashText,
  type Json,
  keyOf,
  RECORD_VERSION,
  type VariantRecord,
} from "./records.ts";
import { parseRoutes } from "./routes/settings.ts";
import type { RouteSettings } from "./routes/types.ts";
import { LineError, parseToml, type TomlTable, type TomlValue } from "./toml.ts";

export const CONFIG_FILE = "molabel.toml";

/** `molabel init` starts every value it could not guess with this, so the config cannot run. */
export const PLACEHOLDER = "TODO(molabel)";

/** The first text value, alone or in a list, that is still an init placeholder. */
function findPlaceholder(value: TomlValue, path: string): { path: string; text: string } | null {
  if (typeof value === "string") {
    return value.startsWith(PLACEHOLDER) ? { path, text: value } : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPlaceholder(item as TomlValue, path);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value as TomlTable)) {
      const found = findPlaceholder(item, path === "" ? key : `${path}.${key}`);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

/** The store's folder inside the project. It is never part of a tree hash. */
export const STORE_FOLDER = ".molabel";

/** Replaced in the run command by the project folder, so the command finds its files. */
export const PROJECT_PLACEHOLDER = "{project}";

const DEFAULT_TRIALS = 1;
const DEFAULT_TIMEOUT_S = 300;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_CHECK_TIMEOUT_S = 30;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const NAME_RULE =
  'must start with a letter or digit and use only letters, digits, ".", "_" and "-"';

/**
 * How molabel's own code checks work: how text is compared, how JSON and the key are read,
 * and how a check command gives its answer. It is part of every code grader's identity, so
 * bumping it regrades every code check. Version 2: a command answers in its answer file, and
 * a JSON check reads the key before the output.
 */
export const CODE_CHECKS_VERSION = 2;

/** The names of measurements molabel records itself start with this. */
export const OWN_MEASUREMENT = "molabel.";

const TOP_LEVEL_KEYS = new Set([
  "run",
  "cases",
  "stages",
  "trials",
  "timeout",
  "concurrency",
  "splits",
  "keys",
  "variants",
  "checks",
  "claims",
  "measurements",
  "inputs",
  "setup",
  "link",
  "routes",
  "people",
  "mask",
]);
const CHECK_KEYS = new Set([
  "stage",
  "type",
  "key",
  "value",
  "fields",
  "command",
  "timeout",
  "parts",
]);
const JUDGE_KEYS = new Set([
  "by",
  "stage",
  "key",
  "route",
  "question",
  "batch",
  "known",
  "known_pass",
  "known_min",
  "agrees_with",
  "sample",
  "parts",
  "context",
  "quote",
]);
const PERSON_KEYS = new Set(["by", "stage", "key", "question", "answer", "min", "max", "variants"]);
const DEFAULT_PASS: PassRule = { share: 0.9, minPerAnswer: 5 };
/** The settings each type of check takes, besides `stage`, `type` and `key`. */
type CodeTest = Exclude<CheckTest, JudgeTest | PersonTest>;
const CHECK_SETTINGS: Record<CodeTest["type"], readonly string[]> = {
  contains: ["value"],
  equals: ["value"],
  json: ["fields"],
  command: ["command", "timeout"],
};
const CLAIM_KEYS = new Set(["text", "measure", "left", "right", "improve_by", "regress_by"]);
const CASE_FIELDS = new Set([
  "id",
  "input",
  "key",
  "family",
  "group",
  "split",
  "stages",
  "parts",
  "context",
]);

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
  /** The stages this case has, in declared order: every declared stage unless it names some. */
  readonly stages: readonly string[];
  /**
   * The case's lists of parts, by name, for checks that grade one part at a time. Like the
   * key they are grading-side: never given to the run command and not part of the case's key,
   * so editing them reruns no trial. Each part verdict depends on its part's data instead.
   */
  readonly parts: ReadonlyMap<string, readonly Part[]>;
  /**
   * The source material a judged check with `context = true` is shown, by stage: one file for
   * every stage the case has, or a file per stage. Grading-side like the key: never given to
   * the run command and not part of the case's key. Null when the case names none.
   */
  readonly context: ReadonlyMap<string, ContextFile> | null;
}

/**
 * A case's context file: its path as written, its full path, and `read`, which reads it the
 * first time it is called and gives the same result after, so a command that never needs a
 * context never reads one, and one that does reads each file once.
 */
export interface ContextFile {
  readonly file: string;
  readonly path: string;
  readonly read: () => ContextText;
}

/** A context file as read: its text and content hash, or why it could not be read. */
export type ContextText =
  | { readonly text: string; readonly hash: Hash; readonly file: string }
  | { readonly error: string; readonly file: string };

/** One part of a case: its id, unique in its list, and the whole object as its data. */
export interface Part {
  readonly id: string;
  readonly data: Json;
}

/**
 * What a code check tests. With `key` the case's key is the expected text (`contains`,
 * `equals`) or the expected JSON (`json`), or is handed to the command (`command`).
 */
export type CheckTest = TextTest | JsonTest | CommandTest | JudgeTest | PersonTest;

/**
 * A check a person answers in `molabel review`: pass or fail, or a score on a scale. A score
 * counts in a decision as (score - min) / (max - min), from 0 to 1.
 */
export interface PersonTest {
  readonly type: "person";
  readonly key: boolean;
  readonly question: string;
  readonly answer: "pass_fail" | "scale" | "pick";
  readonly scale: { readonly min: number; readonly max: number } | null;
  /** For a pick: the variants whose outputs are shown side by side, by name. */
  readonly variants: readonly string[] | null;
}

/** How molabel asks a person and reads the answer. Part of every person check's grader. */
export const PERSON_CHECKS_VERSION = 1;

/** The pass rule of a judge check: per answer, at least `minPerAnswer` items and `share` right. */
export interface PassRule {
  readonly share: number;
  readonly minPerAnswer: number;
}

/** A check answered by a model through a route: `by = "judge"`. */
export interface JudgeTest {
  readonly type: "judge";
  readonly key: boolean;
  readonly route: RouteSettings;
  readonly question: string;
  /** How many checks go in one call. */
  readonly batch: number;
  /** The known-answer items file, as an absolute path, or null when none is named. */
  readonly known: string | null;
  readonly pass: PassRule;
  /**
   * A check this judge should agree with: a pass or fail person check on the same stage, or a
   * second judged check that answers the same items. The report says how often they agree. It
   * does not change this judge's answers, so it is not in its identity.
   */
  readonly agreesWith: string | null;
  /**
   * For a second judge: the share of items, from 0 to 1, it is asked about. An item is in the
   * sample by a hash of its identity, so the same items stay sampled. 1 when not set.
   */
  readonly sample: number;
  /** Whether the judge is shown the case's context for the stage. */
  readonly context: boolean;
  /** Whether a "yes" must quote the output, and the quote must be found in it. */
  readonly quote: boolean;
}

/** Compares with the key, or with a fixed value: never both, never neither. */
export type TextTest =
  | { readonly type: "contains" | "equals"; readonly key: true; readonly value: null }
  | { readonly type: "contains" | "equals"; readonly key: false; readonly value: string };

export interface JsonTest {
  readonly type: "json";
  readonly key: boolean;
  readonly fields: readonly string[];
}

export interface CommandTest {
  readonly type: "command";
  readonly key: boolean;
  readonly command: readonly string[];
  readonly timeoutS: number;
}

/**
 * A check from `[checks.<name>]`: one question asked of one stage of every trial, or of each
 * of several stages. A check on several stages has `stage` "*" and lists them in `stages`;
 * each slot reads it through `atStage`, a view of it on that one stage.
 */
export interface Check {
  readonly name: string;
  readonly stage: string;
  /** For a check on several stages: the declared stages it reads, in declared order. */
  readonly stages?: readonly string[];
  /** Set on the view `atStage` gives, so a verdict on a missing stage names its stage. */
  readonly perStage?: true;
  readonly test: CheckTest;
  readonly record: CheckRecord;
  readonly key: Hash;
  readonly grader: GraderRecord;
  readonly graderKey: Hash;
  /** The case parts list this check grades one part at a time, or null for whole outputs. */
  readonly parts: string | null;
}

export interface Claim {
  readonly name: string;
  readonly record: ClaimRecord;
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
  readonly checks: readonly Check[];
  /** Checks that own plan slots and can be measured by claims. */
  readonly primaryChecks: readonly Check[];
  readonly claims: readonly Claim[];
  /** Hash of the claims as read, so comments and table order do not change it. */
  readonly claimsFile: Hash;
  /** The stage in which the run command reports named numbers as a JSON object, if any. */
  readonly measurements: string | null;
  /** Ignored files and folders, relative to the project, that are part of the tree hash. */
  readonly inputs: readonly string[];
  /** The command that installs dependencies in a fresh git worktree, or null. */
  readonly setup: readonly string[] | null;
  /** Folders, relative to the project, linked into a worktree from the main checkout. */
  readonly link: readonly string[];
  /** The cases file, as `cases` names it, relative to the project. */
  readonly casesPath: string;
  /** The keys file, as `keys` names it, or null when every key is inline. */
  readonly keysPath: string | null;
  /** The split this config's `cases` are of. */
  readonly split: string;
  /** Every split and its access: practice is always there and open. */
  readonly splits: ReadonlyMap<string, "open" | "sealed">;
  /** The cases of every split, for what must see them all, such as import diagnostics and code hashing. */
  readonly allCases: readonly Case[];
  /** Each second judge's name, with the name of the first judge whose agrees_with names it. */
  readonly secondJudges: ReadonlyMap<string, string>;
  /** The model routes `[routes.<name>]` names. Running and code checks never use them. */
  readonly routes: readonly RouteSettings[];
  /**
   * "none" turns off every human step. No check can be answered by a person yet, so nothing
   * ever waits for one either way.
   */
  readonly people: "none" | "optional";
  /** Words hidden from a reviewer in every output and key `molabel review` shows. */
  readonly mask: readonly string[];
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
 * `key`, `family`, `group` and `split`. Family defaults to the id and group to the
 * family. A family in two groups is refused. `splits` names the declared splits besides
 * practice; `keys` gives keys read from a keys file, which a case may not also have inline.
 */
export function parseCases(
  text: string,
  file: string,
  splits: ReadonlySet<string>,
  declared: readonly string[],
  folder: string = dirname(file),
  keys: ReadonlyMap<
    string,
    { readonly key: string; readonly file: string; readonly line: number }
  > = new Map(),
): Case[] {
  // One handle per context file, however many cases or stages name it; it reads on first use.
  const handles = new Map<string, ContextFile>();
  const readContext = (path: string): ContextFile => {
    const full = isAbsolute(path) ? path : join(folder, path);
    let handle = handles.get(full);
    if (handle === undefined) {
      let found: ContextText | undefined;
      handle = {
        file: path,
        path: full,
        read: () => {
          if (found === undefined) {
            try {
              const text = readFileSync(full, "utf8");
              found = { text, hash: hashText(text), file: path };
            } catch (error) {
              found = {
                error: `cannot read the context file ${path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`,
                file: path,
              };
            }
          }
          return found;
        },
      };
      handles.set(full, handle);
    }
    return handle;
  };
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
    const inline = text("key", false) ?? null;
    const fromFile = keys.get(id);
    if (inline !== null && fromFile !== undefined) {
      throw new LineError(fromFile.file, fromFile.line, `case ${id} has a key in ${file} too`);
    }
    const expected = inline ?? fromFile?.key ?? null;
    const family = text("family", false) ?? id;
    const group = text("group", false) ?? family;
    let split: string | undefined;
    if (fields.split !== undefined) {
      if (typeof fields.split !== "string" || fields.split === "") {
        fail("split must be the name of a split");
      }
      if (fields.split !== PRACTICE && !splits.has(fields.split as string)) {
        fail(`split ${fields.split} is not declared in [splits]`);
      }
      split = fields.split === PRACTICE ? undefined : (fields.split as string);
    }
    let own: string[] | null = null;
    if (fields.stages !== undefined) {
      const list = fields.stages;
      if (
        !Array.isArray(list) ||
        list.length === 0 ||
        list.some((stage) => typeof stage !== "string")
      ) {
        fail("stages must be a non-empty list of declared stage names");
      }
      const names = list as string[];
      const unknownStage = names.find((stage) => !declared.includes(stage));
      if (unknownStage !== undefined) {
        fail(
          `stages names ${unknownStage}, which is not a declared stage; declared: ${declared.join(", ")}`,
        );
      }
      if (new Set(names).size !== names.length) {
        fail("stages names a stage twice");
      }
      if (
        names.some(
          (stage, at) =>
            at > 0 && declared.indexOf(stage) < declared.indexOf(names[at - 1] as string),
        )
      ) {
        fail(
          `stages must be in declared order: ${declared.filter((stage) => names.includes(stage)).join(", ")}`,
        );
      }
      own = names;
    }
    const parts = new Map<string, Part[]>();
    if (fields.parts !== undefined) {
      const lists = fields.parts;
      if (typeof lists !== "object" || lists === null || Array.isArray(lists)) {
        fail("parts must be an object from a list name to a list of parts");
      }
      for (const [list, entries] of Object.entries(lists as Record<string, unknown>)) {
        if (!Array.isArray(entries)) {
          fail(`parts.${list} must be a list of parts`);
        }
        const seen = new Set<string>();
        const read: Part[] = [];
        for (const entry of entries as unknown[]) {
          const id = (entry as { id?: unknown } | null)?.id;
          if (
            typeof entry !== "object" ||
            entry === null ||
            Array.isArray(entry) ||
            typeof id !== "string" ||
            id === ""
          ) {
            fail(`each part in parts.${list} must be an object with a non-empty string id`);
          }
          if (seen.has(id as string)) {
            fail(`parts.${list} has the id ${id} twice`);
          }
          seen.add(id as string);
          read.push({ id: id as string, data: entry as Json });
        }
        parts.set(list, read);
      }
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
      ...(split === undefined ? {} : { split }),
      input: hashText(input),
      key: expected === null ? null : hashText(expected),
      ...(own === null ? {} : { stages: own }),
    };
    const has = own ?? declared;
    let context: Map<string, ContextFile> | null = null;
    if (fields.context !== undefined) {
      const value = fields.context;
      context = new Map();
      if (typeof value === "string" && value !== "") {
        const source = readContext(value);
        for (const stage of has) {
          context.set(stage, source);
        }
      } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        for (const [stage, path] of Object.entries(value as Record<string, unknown>)) {
          if (!has.includes(stage)) {
            fail(`context names stage ${stage}, which this case does not have`);
          }
          if (typeof path !== "string" || path === "") {
            fail(`context.${stage} must be the path of a file`);
          }
          context.set(stage, readContext(path as string));
        }
      } else {
        fail("context must be the path of a file, or an object from a stage to the path of a file");
      }
    }
    cases.push({ record, key: keyOf(record), input, expected, stages: has, parts, context });
  }
  return cases;
}

/** A check's raw table from `[checks]`, or undefined. */
function table(checks: TomlValue | undefined, name: string): TomlTable | undefined {
  if (typeof checks !== "object" || checks === null || Array.isArray(checks)) {
    return undefined;
  }
  const found = (checks as TomlTable)[name];
  return typeof found === "object" && found !== null && !Array.isArray(found)
    ? (found as TomlTable)
    : undefined;
}

/** The split a case is in: practice unless it names another. */
export function splitOf(testCase: Pick<Case, "record">): string {
  return testCase.record.split ?? PRACTICE;
}

/** The stages a check gives a case slots on: its one stage, or those of its stages the case has. */
export function checkStages(
  check: Pick<Check, "stage" | "stages">,
  testCase: Pick<Case, "stages">,
): readonly string[] {
  return check.stages === undefined
    ? [check.stage]
    : check.stages.filter((stage) => testCase.stages.includes(stage));
}

/** A check on several stages seen on one of them, graded as a check on that stage alone. */
export function atStage<T extends Check>(check: T, stage: string): T {
  const { stages: _stages, ...rest } = check;
  return { ...rest, stage, perStage: true } as T;
}

/**
 * Whether a check applies to a case: the case has the check's stage, or for a check on several
 * stages one of them. It depends on the case alone, never on a trial or an output, so it is
 * the same before, during and after a run.
 */
export function checkApplies(
  check: Pick<Check, "stage" | "parts"> & Partial<Pick<Check, "stages">>,
  testCase: Pick<Case, "stages" | "parts">,
): boolean {
  if (check.stages !== undefined) {
    return check.stages.some((stage) => checkApplies({ stage, parts: check.parts }, testCase));
  }
  if (!testCase.stages.includes(check.stage)) {
    return false;
  }
  return check.parts === null || (testCase.parts.get(check.parts)?.length ?? 0) > 0;
}

/** Whether a check applies to at least one of `cases`. A check that applies to none needs nothing. */
export function appliesToAny(
  check: Pick<Check, "stage" | "parts"> & Partial<Pick<Check, "stages">>,
  cases: readonly Pick<Case, "stages" | "parts">[],
): boolean {
  return cases.some((testCase) => checkApplies(check, testCase));
}

/**
 * The files that only describe how a project is graded: molabel.toml and the cases file. The
 * working-tree hash leaves them out, since what in them can change a trial is already in the
 * case keys, the variant settings and the evaluation hash.
 */
export function gradingFiles(
  config: Pick<Config, "casesPath" | "keysPath" | "allCases" | "checks">,
  known = knownAnswerFiles(config),
): string[] {
  const files = new Set([CONFIG_FILE, config.casesPath, ...known]);
  if (config.keysPath !== null) {
    files.add(config.keysPath);
  }
  // Context files affect grading on their cases.
  for (const testCase of config.allCases) {
    for (const source of testCase.context?.values() ?? []) {
      files.add(source.path);
    }
  }
  return [...files];
}

/** Calibration fixtures and their referenced context files, for every judge. */
export function knownAnswerFiles(config: Pick<Config, "checks">): string[] {
  const files = new Set<string>();
  for (const check of config.checks) {
    if (check.test.type !== "judge" || check.test.known === null) {
      continue;
    }
    files.add(check.test.known);
    let text = "";
    try {
      text = readFileSync(check.test.known, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      try {
        const named = (JSON.parse(line) as { context_file?: unknown }).context_file;
        if (typeof named === "string" && named !== "") {
          files.add(isAbsolute(named) ? named : join(dirname(check.test.known), named));
        }
      } catch {
        // A line that is not JSON names no file; calibrate says what is wrong with it.
      }
    }
  }
  return [...files];
}

/** The split a command works on when it names none, open to everyone. */
export const PRACTICE = "practice";

/** Access when a trial was run or imported, independent of later config edits. */
export function trialExposure(config: Pick<Config, "split" | "splits">): { ranOpenOn?: string } {
  return config.split !== PRACTICE && config.splits.get(config.split) === "open"
    ? { ranOpenOn: config.split }
    : {};
}

/**
 * Reads `molabel.toml` and the cases it names, and keeps the cases of one split: `practice`
 * unless `split` names another. Its plan lists only these cases.
 */
export function loadConfig(project: string, split: string = PRACTICE): Config {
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
  const placeholder = findPlaceholder(root, "");
  if (placeholder !== null) {
    fail(
      placeholder.path,
      `${placeholder.path} still holds a placeholder from molabel init: ${placeholder.text.slice(PLACEHOLDER.length).replace(/^[:\s]+/, "")}`,
    );
  }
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
    if (!NAME.test(stage)) {
      fail("stages", `stage ${JSON.stringify(stage)} ${NAME_RULE}`);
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

  // Optional: `molabel compare` needs no declared variant.
  const variantsTable = root.variants ?? {};
  if (!isTable(variantsTable)) {
    fail("variants", "variants must hold [variants.<name>] tables");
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

  // Each split's access: practice is open, and any other split must be declared.
  const splits = new Map<string, "open" | "sealed">([[PRACTICE, "open"]]);
  if (root.splits !== undefined) {
    if (typeof root.splits !== "object" || root.splits === null || Array.isArray(root.splits)) {
      fail("splits", 'splits must be a table from a split name to "open" or "sealed"');
    }
    for (const [name, access] of Object.entries(root.splits as TomlTable)) {
      if (!NAME.test(name)) {
        fail(`splits.${name}`, `split ${JSON.stringify(name)} ${NAME_RULE}`);
      }
      if (access !== "open" && access !== "sealed") {
        fail(`splits.${name}`, `splits.${name} must be "open" or "sealed"`);
      }
      if (name === PRACTICE && access !== "open") {
        fail(`splits.${name}`, "the practice split is always open");
      }
      splits.set(name, access as "open" | "sealed");
    }
  }
  if (!splits.has(split)) {
    throw new LineError(
      CONFIG_FILE,
      null,
      `no split named ${split}; the splits are ${[...splits.keys()].join(", ")}`,
    );
  }

  // Keys may live in their own file, one {"id", "key"} object per line.
  const keysValue = root.keys;
  if (keysValue !== undefined && (typeof keysValue !== "string" || keysValue === "")) {
    fail("keys", "keys must be the path of a .jsonl file");
  }
  const keysPath = typeof keysValue === "string" ? keysValue : null;
  const keyed = new Map<string, { key: string; file: string; line: number }>();
  if (keysPath !== null) {
    let keysText: string;
    try {
      keysText = readFileSync(join(project, keysPath), "utf8");
    } catch {
      fail("keys", `cannot read the keys file ${keysPath}`);
    }
    for (const [index, line] of (keysText as string).split(/\r?\n/).entries()) {
      if (line.trim() === "") {
        continue;
      }
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        throw new LineError(keysPath, index + 1, "is not a JSON object");
      }
      const { id, key } = (entry ?? {}) as { id?: unknown; key?: unknown };
      if (typeof id !== "string" || id === "" || typeof key !== "string") {
        throw new LineError(keysPath, index + 1, 'needs "id" and "key" as strings');
      }
      if (keyed.has(id)) {
        throw new LineError(keysPath, index + 1, `gives case ${id} a key twice`);
      }
      keyed.set(id, { key, file: keysPath, line: index + 1 });
    }
  }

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
  const allCases = parseCases(
    casesText,
    casesFile,
    new Set([...splits.keys()].filter((name) => name !== PRACTICE)),
    stages,
    dirname(join(project, casesFile)),
    keyed,
  );
  if (allCases.length === 0) {
    fail("cases", `${casesFile} holds no cases`);
  }
  const ids = new Set(allCases.map((entry) => entry.record.id));
  for (const [id, entry] of keyed) {
    if (!ids.has(id)) {
      throw new LineError(
        entry.file,
        entry.line,
        `names case ${id}, which the cases file does not have`,
      );
    }
  }
  const cases = allCases.filter((entry) => splitOf(entry) === split);

  const people = root.people ?? "optional";
  if (people !== "none" && people !== "optional") {
    fail("people", 'people must be "none" or "optional"');
  }
  const routes = parseRoutes(root.routes, project, fail);
  const checks = parseChecks(
    root.checks,
    stages,
    routes,
    project,
    variants.map((variant) => variant.name),
    fail,
  );
  // Each second judge, by name, with the first judge whose agrees_with names it.
  const secondJudges = new Map<string, string>();
  for (const check of checks) {
    if (check.test.type !== "judge") {
      continue;
    }
    const test = check.test as JudgeTest;
    const at = `checks.${check.name}.agrees_with`;
    const other = checks.find((entry) => entry.name === test.agreesWith);
    if (test.agreesWith === null || other?.test.type !== "judge") {
      if (table(root.checks, check.name)?.sample !== undefined) {
        fail(
          `checks.${check.name}.sample`,
          `checks.${check.name}.sample needs agrees_with naming a judged check`,
        );
      }
    }
    if (test.agreesWith === null) {
      continue;
    }
    if (other?.test.type === "judge") {
      // The second judge must answer the very items the first does.
      const second = other.test;
      const reason =
        other.name === check.name
          ? "a judge cannot be its own second judge"
          : second.agreesWith !== null
            ? `second judge ${other.name} has agrees_with itself; a second judge agrees with no other`
            : JSON.stringify(other.stages ?? other.stage) !==
                JSON.stringify(check.stages ?? check.stage)
              ? `second judge ${other.name} must read the same stage or stages as checks.${check.name}`
              : other.parts !== check.parts
                ? `second judge ${other.name} must grade the same parts as checks.${check.name}`
                : second.key !== test.key
                  ? `second judge ${other.name} must show the key as checks.${check.name} does`
                  : second.context !== test.context || second.quote !== test.quote
                    ? `second judge ${other.name} must have the same context and quote settings as checks.${check.name}`
                    : null;
      if (reason !== null) {
        fail(at, `${at}: ${reason}`);
      }
      const owner = secondJudges.get(other.name);
      if (owner !== undefined) {
        fail(at, `${at}: second judge ${other.name} already belongs to ${owner}`);
      }
      secondJudges.set(other.name, check.name);
      continue;
    }
    if (
      other === undefined ||
      other.test.type !== "person" ||
      other.test.answer !== "pass_fail" ||
      other.stage !== check.stage
    ) {
      fail(
        at,
        "agrees_with must name a judged check, or a pass or fail person check on the same stage",
      );
    }
    if (check.parts !== null) {
      fail(
        at,
        "agrees_with a person compares whole outputs, so it cannot be set on a check with parts",
      );
    }
  }
  const claims = parseClaims(
    root.claims,
    new Set(checks.map((check) => check.name)),
    new Set(variants.map((variant) => variant.name)),
    fail,
  );
  const primaryChecks = checks.filter((check) => !secondJudges.has(check.name));
  for (const claim of claims.claims) {
    if (secondJudges.has(claim.record.measure)) {
      fail(
        `claims.${claim.name}.measure`,
        `measure ${claim.record.measure} is a second judge, whose verdicts never count toward a claim`,
      );
    }
    const check = checks.find((entry) => entry.name === claim.record.measure);
    const shown = check?.test.type === "person" ? check.test.variants : null;
    if (shown !== null && shown !== undefined) {
      for (const side of [claim.record.left, claim.record.right]) {
        if (!shown.includes(side)) {
          fail(
            `claims.${claim.name}`,
            `${side} is not one of the variants pick check ${claim.record.measure} shows`,
          );
        }
      }
    }
  }

  const measurements = root.measurements ?? null;
  if (
    measurements !== null &&
    (typeof measurements !== "string" || !stages.includes(measurements))
  ) {
    fail("measurements", "measurements must name a declared stage");
  }

  const inputs = projectPaths(root.inputs, failAt("inputs"), "inputs");
  const link = projectPaths(root.link, failAt("link"), "link");
  let setup: string[] | null = null;
  if (root.setup !== undefined) {
    setup = stringList(root.setup, failAt("setup"), "setup");
    if (setup.length === 0 || setup[0] === "") {
      fail("setup", "setup must name a command");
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
    checks,
    claims: claims.claims,
    claimsFile: claims.hash,
    measurements,
    inputs,
    setup,
    link,
    routes,
    casesPath: casesFile,
    keysPath,
    split,
    splits,
    allCases,
    secondJudges,
    primaryChecks,
    people,
    mask:
      root.mask === undefined
        ? []
        : stringList(root.mask, failAt("mask"), "mask").filter((word) => word !== ""),
    evaluation: {
      run,
      stages,
      cases: cases.map((entry) => entry.key).sort(),
      checks: primaryChecks.map((check) => check.key).sort(),
    },
  };
}

/**
 * Why `path` is not a path strictly inside a folder, or null when it is. Either separator
 * counts, since Windows reads both. Each name is checked whole, so "..cache" is a name and
 * ".." is not. A name is compared as Windows reads it, without trailing dots and spaces and
 * in any case, so ".GIT." is ".git".
 */
export function projectPathProblem(path: string): string | null {
  const parts = path.split(/[\\/]/).filter((part) => part !== "" && part !== ".");
  if (
    parts.length === 0 ||
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    parts.some((part) => /^\.\.+$/.test(part) || part.includes(":"))
  ) {
    return "each must be a path inside the project folder";
  }
  const names = parts.map((part) => part.replace(/[. ]+$/, "").toLowerCase());
  if (names.includes(".git")) {
    return "a .git folder belongs to git";
  }
  if (names[0] === STORE_FOLDER) {
    return `${STORE_FOLDER} is molabel's own folder`;
  }
  return null;
}

/** A list of paths strictly inside the project folder, by `projectPathProblem`. */
function projectPaths(
  value: TomlValue | undefined,
  fail: (detail: string) => never,
  name: string,
): string[] {
  const paths = stringList(value ?? [], fail, name);
  for (const path of paths) {
    const problem = projectPathProblem(path);
    if (problem !== null) {
      fail(`${name} holds ${JSON.stringify(path)}; ${problem}`);
    }
  }
  return paths;
}

/**
 * The config with every variant placed on `tree`, the working tree's hash. Named variants run
 * in the working tree, so an edit to the project's files gives them new keys and the trials
 * stored before it stop counting.
 */
export function onTree(config: Config, tree: Hash | null): Config {
  return {
    ...config,
    variants: config.variants.map((variant) => {
      const record: VariantRecord = { ...variant.record, tree };
      return { name: variant.name, record, key: keyOf(record) };
    }),
  };
}

type Fail = (path: string, detail: string) => never;

/** The `[<name>.<entry>]` tables under `name`, each with a valid entry name. */
function tablesOf(value: TomlValue | undefined, name: string, fail: Fail): [string, TomlTable][] {
  if (value === undefined) {
    return [];
  }
  if (!isTable(value)) {
    fail(name, `${name} must hold [${name}.<name>] tables`);
  }
  return Object.entries(value).map(([entry, table]): [string, TomlTable] => {
    const path = `${name}.${entry}`;
    if (!NAME.test(entry)) {
      fail(path, `the name ${JSON.stringify(entry)} ${NAME_RULE}`);
    }
    if (!isTable(table)) {
      fail(path, `${path} must be a [${path}] table`);
    }
    return [entry, table];
  });
}

/**
 * A check's `stage`: one declared stage, "*" for every declared stage, or a list of declared
 * stages in declared order. `written` is the value as given, which goes in the check's
 * identity, so a check on one stage keeps exactly the identity it has always had.
 */
function readStage(
  value: unknown,
  declared: readonly string[],
  refuse: (message: string) => never,
): { stage: string; stages?: readonly string[]; written: Json } {
  if (typeof value === "string") {
    if (value === "*") {
      return { stage: "*", stages: declared, written: "*" };
    }
    if (!declared.includes(value)) {
      refuse('must name a declared stage, "*" or a list of declared stages');
    }
    return { stage: value, written: value };
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== "string")
  ) {
    refuse('must name a declared stage, "*" or a list of declared stages');
  }
  const names = value as string[];
  const unknown = names.find((name) => !declared.includes(name));
  if (unknown !== undefined) {
    refuse(`names ${unknown}, which is not a declared stage; declared: ${declared.join(", ")}`);
  }
  if (new Set(names).size !== names.length) {
    refuse("names a stage twice");
  }
  if (
    names.some(
      (name, at) => at > 0 && declared.indexOf(name) < declared.indexOf(names[at - 1] as string),
    )
  ) {
    refuse(
      `must list stages in declared order: ${declared.filter((name) => names.includes(name)).join(", ")}`,
    );
  }
  return { stage: "*", stages: names, written: names };
}

/**
 * Reads `[checks.<name>]`. A check names a stage and a `type`, and what it compares with:
 * `key = true` for the case's key, or a fixed `value` for `contains` and `equals`.
 */
function parseChecks(
  value: TomlValue | undefined,
  stages: readonly string[],
  routes: readonly RouteSettings[],
  project: string,
  variantNames: readonly string[],
  fail: Fail,
): Check[] {
  return tablesOf(value, "checks", fail).map(([name, table]) => {
    const path = `checks.${name}`;
    const at = (key: string): string => (table[key] === undefined ? path : `${path}.${key}`);
    const by = table.by ?? "code";
    if (table.parts !== undefined && (typeof table.parts !== "string" || table.parts === "")) {
      fail(at("parts"), "parts must name a list of parts in the cases file");
    }
    if (by === "person" && table.parts !== undefined) {
      fail(
        at("parts"),
        "parts is for command checks and judged checks, not checks answered by a person",
      );
    }
    if (by === "person") {
      return parsePersonCheck(name, table, stages, variantNames, fail);
    }
    if (by === "judge") {
      return parseJudgeCheck(name, table, stages, routes, project, fail);
    }
    if (by !== "code") {
      fail(at("by"), 'by must be "code", "judge" or "person"');
    }
    for (const key of Object.keys(table)) {
      if (key === "by") {
        continue;
      }
      if (!CHECK_KEYS.has(key)) {
        fail(at(key), `unknown check setting ${key}`);
      }
    }
    const {
      stage,
      stages: every,
      written,
    } = readStage(table.stage, stages, (message) => fail(at("stage"), `${path}.stage ${message}`));
    const type = table.type;
    if (typeof type !== "string" || !Object.hasOwn(CHECK_SETTINGS, type)) {
      fail(at("type"), `${path}.type must be "contains", "equals", "json" or "command"`);
    }
    const checkType = type as CodeTest["type"];
    for (const setting of ["value", "fields", "command", "timeout"]) {
      if (table[setting] !== undefined && !CHECK_SETTINGS[checkType].includes(setting)) {
        fail(at(setting), `${setting} does not apply to a ${checkType} check`);
      }
    }
    if (table.key !== undefined && typeof table.key !== "boolean") {
      fail(at("key"), "key must be true or false");
    }
    const key = table.key === true;
    let test: CheckTest;
    if (checkType === "contains" || checkType === "equals") {
      const text = table.value;
      if (key === (text !== undefined)) {
        fail(path, `${path} needs exactly one of key = true or value`);
      }
      if (text !== undefined && typeof text !== "string") {
        fail(at("value"), "value must be a string");
      }
      test =
        text === undefined
          ? { type: checkType, key: true, value: null }
          : { type: checkType, key: false, value: text };
    } else if (checkType === "json") {
      const fields = stringList(
        table.fields ?? [],
        (detail) => fail(at("fields"), detail),
        "fields",
      );
      test = { type: checkType, key, fields };
    } else {
      if (table.command === undefined) {
        fail(path, `${path} needs a command`);
      }
      const command = stringList(table.command, (detail) => fail(at("command"), detail), "command");
      if (command.length === 0 || command[0] === "") {
        fail(at("command"), "command must name a command");
      }
      const timeoutS = table.timeout ?? DEFAULT_CHECK_TIMEOUT_S;
      if (typeof timeoutS !== "number" || !(timeoutS > 0) || !Number.isFinite(timeoutS)) {
        fail(at("timeout"), "timeout must be a number of seconds above 0");
      }
      test = { type: checkType, key, command, timeoutS };
    }
    const parts = typeof table.parts === "string" ? table.parts : null;
    if (parts !== null && test.type !== "command") {
      fail(
        at("parts"),
        "parts is for command checks and judged checks; an equals, contains or json check reads whole outputs",
      );
    }
    // Everything that could change an answer: the stage, the test and how molabel runs it.
    const spec = (
      parts === null ? { stage: written, ...test } : { stage: written, ...test, parts }
    ) as Json;
    const record: CheckRecord = {
      v: RECORD_VERSION,
      kind: "check",
      name,
      by: "code",
      answer: "pass_fail",
      ask: canonicalJson(spec),
      scale: null,
    };
    const grader: GraderRecord = {
      v: RECORD_VERSION,
      kind: "grader",
      by: "code",
      identity: { codeChecks: CODE_CHECKS_VERSION, check: spec },
    };
    return {
      name,
      stage,
      ...(every === undefined ? {} : { stages: every }),
      test,
      record,
      key: keyOf(record),
      grader,
      graderKey: keyOf(grader),
      parts,
    };
  });
}

/** A number setting that must pass `valid`, or its default. */
function numberSetting(
  table: TomlTable,
  key: string,
  fallback: number,
  valid: (value: number) => boolean,
  rule: string,
  at: (key: string) => string,
  fail: Fail,
): number {
  const value = table[key] ?? fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || !valid(value)) {
    fail(at(key), `${key} must be ${rule}`);
  }
  return value;
}

/**
 * Reads a `by = "judge"` check: the stage, the route it asks through, the question, whether
 * the judge sees the case's key, the batch size, and the known-answer items with their pass
 * rule. The grader's identity holds everything that could change an answer.
 */
function parseJudgeCheck(
  name: string,
  table: TomlTable,
  stages: readonly string[],
  routes: readonly RouteSettings[],
  project: string,
  fail: Fail,
): Check {
  const path = `checks.${name}`;
  const at = (key: string): string => (table[key] === undefined ? path : `${path}.${key}`);
  for (const key of Object.keys(table)) {
    if (!JUDGE_KEYS.has(key)) {
      fail(at(key), `unknown judge check setting ${key}`);
    }
  }
  const {
    stage,
    stages: every,
    written,
  } = readStage(table.stage, stages, (message) => fail(at("stage"), `${path}.stage ${message}`));
  const routeName = table.route;
  const route = routes.find((entry) => entry.name === routeName);
  if (typeof routeName !== "string" || route === undefined) {
    fail(at("route"), `${path}.route must name a [routes.<name>] table`);
  }
  const question = table.question;
  if (typeof question !== "string" || question.trim() === "") {
    fail(at("question"), `${path}.question must be a non-empty string`);
  }
  if (table.key !== undefined && typeof table.key !== "boolean") {
    fail(at("key"), "key must be true or false");
  }
  const batch = numberSetting(
    table,
    "batch",
    1,
    (n) => Number.isInteger(n) && n >= 1 && n <= 100,
    "a whole number from 1 to 100",
    at,
    fail,
  );
  const known = table.known;
  if (known !== undefined && (typeof known !== "string" || known === "")) {
    fail(at("known"), "known must name a file of known-answer items");
  }
  const pass: PassRule = {
    share: numberSetting(
      table,
      "known_pass",
      DEFAULT_PASS.share,
      (n) => n > 0 && n <= 1,
      "a share above 0 and at most 1",
      at,
      fail,
    ),
    minPerAnswer: numberSetting(
      table,
      "known_min",
      DEFAULT_PASS.minPerAnswer,
      (n) => Number.isInteger(n) && n >= 1,
      "a whole number of items, at least 1",
      at,
      fail,
    ),
  };
  const agreesWith = table.agrees_with;
  if (agreesWith !== undefined && (typeof agreesWith !== "string" || agreesWith === "")) {
    fail(at("agrees_with"), "agrees_with must name a person check");
  }
  const parts = typeof table.parts === "string" ? table.parts : null;
  const sample = table.sample ?? 1;
  if (typeof sample !== "number" || !(sample >= 0 && sample <= 1)) {
    fail(at("sample"), `${path}.sample must be a share from 0 to 1`);
  }
  for (const flag of ["context", "quote"] as const) {
    if (table[flag] !== undefined && typeof table[flag] !== "boolean") {
      fail(at(flag), `${path}.${flag} must be true or false`);
    }
  }
  const withContext = table.context === true;
  const withQuote = table.quote === true;
  const test: JudgeTest = {
    context: withContext,
    quote: withQuote,
    agreesWith: typeof agreesWith === "string" ? agreesWith : null,
    sample: sample as number,
    type: "judge",
    key: table.key === true,
    route,
    question,
    batch,
    known: typeof known !== "string" ? null : isAbsolute(known) ? known : join(project, known),
    pass,
  };
  // What could change the judge's answers. The route's name, timeout and key variable cannot,
  // so they are left out. A fake route is named by its script file, as a real route is by its
  // model: editing the script, like a provider changing a model, does not make a new judge.
  const judge = {
    stage: written,
    key: test.key,
    question,
    batch,
    route: {
      type: route.type,
      model: route.model,
      url: route.url,
      command: route.command === null ? null : [...route.command],
      script: route.script,
    },
    // Set only when on, so a judge without them keeps its identity.
    ...(withContext ? { context: true } : {}),
    ...(withQuote ? { quote: true } : {}),
  } as Json;
  const record: CheckRecord = {
    v: RECORD_VERSION,
    kind: "check",
    name,
    by: "judge",
    answer: "pass_fail",
    ask: canonicalJson({
      stage: written,
      key: test.key,
      question,
      ...(parts === null ? {} : { parts }),
      ...(withContext ? { context: true } : {}),
      ...(withQuote ? { quote: true } : {}),
    } as Json),
    scale: null,
  };
  // A judge of parts is shown each part in its own block, so the text that frames it is part of
  // its identity; a judge of whole outputs keeps exactly its identity without it.
  // The same holds for the text that introduces a context block and asks for a quote.
  const grader: GraderRecord = {
    v: RECORD_VERSION,
    kind: "grader",
    by: "judge",
    identity:
      parts === null && !withContext && !withQuote
        ? { judgeCode: JUDGE_CODE_VERSION, prompt: hashText(PROMPT_TEMPLATE), judge }
        : {
            judgeCode: JUDGE_CODE_VERSION,
            prompt: hashText(PROMPT_TEMPLATE),
            ...(parts === null ? {} : { partPrompt: hashText(PART_NOTE) }),
            ...(withContext ? { contextPrompt: hashText(CONTEXT_NOTE) } : {}),
            ...(withQuote ? { quotePrompt: hashText(QUOTE_PROMPT) } : {}),
            judge: parts === null ? judge : { ...(judge as Record<string, Json>), parts },
          },
  };
  return {
    name,
    stage,
    ...(every === undefined ? {} : { stages: every }),
    test,
    record,
    key: keyOf(record),
    grader,
    graderKey: keyOf(grader),
    parts,
  };
}

/**
 * Reads a `by = "person"` check: the stage, the question, `answer` ("pass_fail" by default,
 * or "scale" with whole-number `min` and `max`), and whether the person sees the case's key.
 */
function parsePersonCheck(
  name: string,
  table: TomlTable,
  stages: readonly string[],
  variantNames: readonly string[],
  fail: Fail,
): Check {
  const path = `checks.${name}`;
  const at = (key: string): string => (table[key] === undefined ? path : `${path}.${key}`);
  for (const key of Object.keys(table)) {
    if (!PERSON_KEYS.has(key)) {
      fail(at(key), `unknown person check setting ${key}`);
    }
  }
  const stage = table.stage;
  if (typeof stage !== "string" || stage === "*" || !stages.includes(stage)) {
    fail(
      at("stage"),
      `${path}.stage must name one declared stage: a person check reads one stage, since a person answers one output at a time`,
    );
  }
  const question = table.question;
  if (typeof question !== "string" || question.trim() === "") {
    fail(at("question"), `${path}.question must be a non-empty string`);
  }
  if (table.key !== undefined && typeof table.key !== "boolean") {
    fail(at("key"), "key must be true or false");
  }
  const answer = table.answer ?? "pass_fail";
  if (answer !== "pass_fail" && answer !== "scale" && answer !== "pick") {
    fail(at("answer"), 'answer must be "pass_fail", "scale" or "pick"');
  }
  let variants: string[] | null = null;
  if (answer === "pick") {
    variants =
      table.variants === undefined
        ? [...variantNames]
        : stringList(table.variants, (detail) => fail(at("variants"), detail), "variants");
    const unknownName = variants.find((variant) => !variantNames.includes(variant));
    if (unknownName !== undefined) {
      fail(at("variants"), `variants names ${unknownName}, which is not a [variants.<name>] table`);
    }
    if (new Set(variants).size !== variants.length || variants.length < 2 || variants.length > 9) {
      fail(at("variants"), "a pick shows 2 to 9 different variants side by side");
    }
  } else if (table.variants !== undefined) {
    fail(at("variants"), 'variants is for answer = "pick"');
  }
  let scale: PersonTest["scale"] = null;
  if (answer === "scale") {
    const min = table.min ?? 1;
    const max = table.max;
    if (
      typeof min !== "number" ||
      !Number.isInteger(min) ||
      typeof max !== "number" ||
      !Number.isInteger(max) ||
      max <= min ||
      max - min > 9
    ) {
      fail(
        at("max"),
        "a scale needs whole-number min (default 1) and max, with max above min and at most 9 steps, so each answer is one digit key",
      );
    }
    if (min < 0 || max > 9) {
      fail(
        at("max"),
        "a scale's min and max must lie from 0 to 9, so each answer is one digit key",
      );
    }
    scale = { min, max };
  } else if (table.min !== undefined || table.max !== undefined) {
    fail(at(table.min !== undefined ? "min" : "max"), 'min and max are for answer = "scale"');
  }
  const test: PersonTest = {
    type: "person",
    key: table.key === true,
    question,
    answer,
    scale,
    variants,
  };
  // Only a pick's spec names variants.
  const spec = (
    variants === null
      ? { stage, key: test.key, question, answer, scale }
      : { stage, key: test.key, question, answer, scale, variants }
  ) as Json;
  const record: CheckRecord = {
    v: RECORD_VERSION,
    kind: "check",
    name,
    by: "person",
    answer,
    ask: canonicalJson(spec),
    scale,
  };
  // The check's own grader stands for "a person". Each reviewer's answers are stored under a
  // grader that also names the reviewer; see src/review/queue.ts.
  const grader: GraderRecord = {
    v: RECORD_VERSION,
    kind: "grader",
    by: "person",
    identity: { personChecks: PERSON_CHECKS_VERSION, check: spec },
  };
  return {
    name,
    stage,
    test,
    record,
    key: keyOf(record),
    grader,
    graderKey: keyOf(grader),
    parts: null,
  };
}

/**
 * Reads `[claims.<name>]``: a sentence, the check it is measured by, the two variants it
 * compares, and `improve_by` and `regress_by`, shares from 0 to 1 that default to 0. The hash
 * covers the claims as read, so editing a comment or reordering the tables does not change it.
 */
function parseClaims(
  value: TomlValue | undefined,
  checks: ReadonlySet<string>,
  variants: ReadonlySet<string>,
  fail: Fail,
): { claims: Claim[]; hash: Hash } {
  const read = tablesOf(value, "claims", fail).map(([name, table]) => {
    const path = `claims.${name}`;
    const at = (key: string): string => (table[key] === undefined ? path : `${path}.${key}`);
    for (const key of Object.keys(table)) {
      if (!CLAIM_KEYS.has(key)) {
        fail(at(key), `unknown claim setting ${key}`);
      }
    }
    const text = (key: string): string => {
      const found = table[key];
      if (typeof found !== "string" || found === "") {
        fail(at(key), `${path}.${key} must be a non-empty string`);
      }
      return found;
    };
    const share = (key: string): number => {
      const found = table[key] ?? 0;
      if (typeof found !== "number" || !(found >= 0 && found <= 1)) {
        fail(at(key), `${key} must be a share from 0 to 1`);
      }
      return found;
    };
    const measure = text("measure");
    if (!checks.has(measure)) {
      fail(at("measure"), `measure ${measure} is not a check`);
    }
    const left = text("left");
    const right = text("right");
    if (!variants.has(left)) {
      fail(at("left"), `left names ${left}, which is not a variant`);
    }
    if (!variants.has(right)) {
      fail(at("right"), `right names ${right}, which is not a variant`);
    }
    if (left === right) {
      fail(at("right"), "a claim compares two different variants");
    }
    return {
      name,
      text: text("text"),
      measure,
      left,
      right,
      improveBy: share("improve_by"),
      regressBy: share("regress_by"),
    };
  });
  const hash = hashJson([...read].sort((a, b) => (a.name < b.name ? -1 : 1)));
  const claims = read.map(({ name, ...claim }) => ({
    name,
    record: { v: RECORD_VERSION, kind: "claim" as const, ...claim, claimsFile: hash },
  }));
  return { claims, hash };
}
