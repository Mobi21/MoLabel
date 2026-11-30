import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CONFIG_FILE, PLACEHOLDER } from "./config.ts";
import { findRepo } from "./variants.ts";

export type Language = "node" | "python" | "rust" | "go" | "unknown";

/** What `init` found in the folder. */
export interface Detected {
  readonly language: Language;
  readonly packageManager: string | null;
  readonly git: boolean;
  /** A file that runs the system, relative to the project, or null. */
  readonly entry: string | null;
  /** An existing JSON Lines file of cases or evals, relative to the project, or null. */
  readonly cases: string | null;
  /** The splits other than practice that the cases file's lines name, sorted. */
  readonly splits: readonly string[];
  /** A folder that looks like it holds cases or evals but no JSON Lines file. */
  readonly casesFolder: string | null;
}

/** A value `init` guessed, with what to check, or a placeholder it could not guess. */
export interface Mark {
  readonly line: number;
  readonly key: string;
  readonly kind: "guess" | "placeholder";
  readonly note: string;
}

export interface InitResult {
  readonly wrote: readonly string[];
  readonly detected: Detected;
  readonly marks: readonly Mark[];
  readonly next: readonly string[];
}

export class InitRefused extends Error {}

/** Folders never searched: they are dependencies, build output or tool state. */
const SKIP = new Set([
  "node_modules",
  ".git",
  ".molabel",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".cache",
]);
const MAX_DEPTH = 3;
const CASES_NAME = /(^|[-_.])(cases?|evals?|tests?|examples?|samples?|dataset)([-_.]|$)/i;
const CASES_FOLDER = /^(cases|evals?|datasets?|examples)$/i;
const ENTRY_NAMES = ["agent", "main", "run", "app", "index", "cli"];
const STARTER_CASES = "cases.jsonl";

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Files and folders under `root` to `MAX_DEPTH`, skipping dependency and build folders. */
function walk(root: string): { files: string[]; folders: string[] } {
  const files: string[] = [];
  const folders: string[] = [];
  const visit = (folder: string, depth: number): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name) && !entry.name.startsWith(".")) {
          folders.push(path);
          if (depth < MAX_DEPTH) {
            visit(path, depth + 1);
          }
        }
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  };
  visit(root, 1);
  return { files, folders };
}

const posix = (path: string): string => path.split(sep).join("/");

/** The splits other than practice a cases file's lines name. A line that is not JSON names none. */
function splitsIn(file: string): string[] {
  const names = new Set<string>();
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  for (const line of text.split(/\r?\n/)) {
    try {
      const split = (JSON.parse(line) as { split?: unknown }).split;
      if (typeof split === "string" && split !== "" && split !== "practice") {
        names.add(split);
      }
    } catch {
      // Not a case line; status names what is wrong with the file.
    }
  }
  return [...names].sort();
}

/** Finds the language, package manager, an entry file and existing cases. Reads only. */
export function detect(project: string): Detected {
  const has = (name: string) => existsSync(join(project, name));
  let language: Language = "unknown";
  let packageManager: string | null = null;
  if (has("package.json")) {
    language = "node";
    packageManager = has("pnpm-lock.yaml")
      ? "pnpm"
      : has("yarn.lock")
        ? "yarn"
        : has("bun.lockb") || has("bun.lock")
          ? "bun"
          : "npm";
  } else if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) {
    language = "python";
    packageManager = has("uv.lock") ? "uv" : has("poetry.lock") ? "poetry" : "pip";
  } else if (has("Cargo.toml")) {
    language = "rust";
    packageManager = "cargo";
  } else if (has("go.mod")) {
    language = "go";
    packageManager = "go";
  }

  const { files, folders } = walk(project);
  const relativeFiles = files.map((file) => posix(relative(project, file)));
  let entry: string | null = null;
  if (language === "node") {
    const manifest = readJson(join(project, "package.json"));
    const main = typeof manifest?.main === "string" ? manifest.main : null;
    if (main !== null && has(main)) {
      entry = posix(main);
    }
  }
  if (entry === null) {
    const extensions =
      language === "python"
        ? [".py"]
        : language === "node"
          ? [".mjs", ".js", ".ts"]
          : [".mjs", ".js", ".py"];
    // A top-level file first, then one in src/, named like an entry point.
    for (const prefix of ["", "src/"]) {
      for (const name of ENTRY_NAMES) {
        const found = extensions
          .map((ext) => `${prefix}${name}${ext}`)
          .find((path) => relativeFiles.includes(path));
        if (found !== undefined && entry === null) {
          entry = found;
        }
      }
    }
  }
  const cases =
    relativeFiles.find(
      (path) => path.endsWith(".jsonl") && CASES_NAME.test(path.split("/").at(-1) as string),
    ) ??
    relativeFiles.find((path) => path.endsWith(".jsonl")) ??
    null;
  const casesFolder =
    cases === null
      ? (folders
          .map((folder) => posix(relative(project, folder)))
          .find((path) => CASES_FOLDER.test(path.split("/").at(-1) as string)) ?? null)
      : null;
  return {
    language,
    packageManager,
    git: findRepo(project) !== null,
    entry,
    cases,
    splits: cases === null ? [] : splitsIn(join(project, cases)),
    casesFolder,
  };
}

/** The command that runs `entry`, for its language. */
function runFor(entry: string, language: Language): string[] {
  const path = `{project}/${entry}`;
  if (entry.endsWith(".py")) {
    return ["python", path];
  }
  if (entry.endsWith(".ts") && language === "node") {
    return ["node", "--experimental-strip-types", path];
  }
  return ["node", path];
}

const toml = (value: string | readonly string[]): string => JSON.stringify(value);

/**
 * The starter config. Each line is [text, mark], and a marked line gets the comment that says
 * it is a guess and what to check, or that it is a placeholder to fill in.
 */
function starter(found: Detected, casesFile: string): { text: string; marks: Mark[] } {
  type Line =
    | string
    | {
        readonly text: string;
        readonly key: string;
        readonly kind: Mark["kind"];
        readonly note: string;
      };
  const todo = (what: string) => `${PLACEHOLDER}: ${what}`;
  const guess = (key: string, value: string, note: string): Line => ({
    text: `${key} = ${value}`,
    key,
    kind: "guess",
    note,
  });
  const fill = (key: string, what: string): Line => ({
    text: `${key} = ${toml(todo(what))}`,
    key,
    kind: "placeholder",
    note: what,
  });
  const lines: Line[] = [
    "# MoLabel config, written by molabel init. Lines marked GUESS are values init guessed:",
    "# check each. Lines marked FILL IN hold a placeholder: molabel status names each one",
    "# until it is replaced. Then run molabel status and do what it says.",
    "",
    "# The command that runs your system on ONE case, as a list, started without a shell.",
    "# MoLabel gives it these environment variables:",
    "#   MOLABEL_INPUT     a file holding the case's input",
    "#   MOLABEL_OUTPUT    a folder: write one file per stage there, named after the stage",
    "#   MOLABEL_SETTINGS  the variant's settings below, as JSON",
    "#   MOLABEL_CASE, MOLABEL_TRIAL  the case id and the repeat number",
    "# It runs in an empty folder; {project} is replaced by this folder. Exit 0 when done.",
    found.entry === null
      ? fill("run", 'the command, such as ["node", "{project}/run-one-case.mjs"]')
      : guess(
          "run",
          toml(runFor(found.entry, found.language)),
          `${found.entry} looked like the entry point; it must read MOLABEL_INPUT and write MOLABEL_OUTPUT/answer, so wrap it if it does not`,
        ),
    "",
    "# One JSON object per line: id and input, and optionally key (the right answer, never",
    "# shown to run), family and group (related cases share them), and stages, the",
    "# declared stages this case has when it has only some.",
    found.cases === null
      ? guess(
          "cases",
          toml(casesFile),
          `init wrote ${casesFile} with two examples: replace them with your cases`,
        )
      : guess(
          "cases",
          toml(found.cases),
          `the first JSON Lines file that looked like cases; check each line has id and input`,
        ),
    "# The files run writes into MOLABEL_OUTPUT.",
    guess("stages", toml(["answer"]), "the name of each file your run command writes"),
    "",
    "# No step ever waits for a person.",
    'people = "none"',
    "",
    ...(found.splits.length === 0
      ? []
      : [
          "# The splits your cases name besides practice. A sealed split is kept for a final",
          "# check: a command opens it only with --split <name> --unseal, and each opening is",
          '# recorded. Make a split "open" if you tune on it.',
          "[splits]",
          ...found.splits.map((name) => `${name} = "sealed"`),
          "",
        ]),
    "# What you compare: each variant's settings reach run as MOLABEL_SETTINGS.",
    "[variants.baseline]",
    fill("setting", 'what the baseline sets, such as model = "small-model"'),
    "",
    "[variants.candidate]",
    fill("setting", 'what the candidate changes, such as model = "large-model"'),
    "",
    "# A code check. type is equals, contains, json or command; key = true compares with",
    '# the case\'s key, or set value = "..." instead.',
    "[checks.correct]",
    'stage = "answer"',
    guess(
      "type",
      '"equals"',
      "equals needs the output to match the key exactly, apart from surrounding whitespace",
    ),
    "key = true",
    "",
    "# A judged check asks a model instead. It counts only after molabel calibrate passes",
    "# it on known-answer items. Uncomment it, and a [routes.judge] table, to use it:",
    "# [routes.judge]",
    '# type = "opencode-cli"   # molabel doctor lists the routes on this machine',
    '# model = "opencode-go/deepseek-v4.1-flash"',
    "# [checks.helpful]",
    '# by = "judge"',
    '# stage = "answer"',
    '# route = "judge"',
    '# question = "Does the answer solve the problem?"',
    '# known = "known.jsonl"   # {"output": "...", "answer": "yes" or "no"} per line',
    "",
    "# A claim: one sentence MoLabel decides better, worse or cannot tell, from a check.",
    "[claims.candidate-helps]",
    guess(
      "text",
      '"The candidate passes the check more often than the baseline"',
      "say what you expect",
    ),
    'measure = "correct"',
    'left = "candidate"',
    'right = "baseline"',
  ];
  if (found.git) {
    lines.push(
      "",
      "# This is a git repository: molabel compare <ref> compares your working tree with a",
      "# commit, using run, cases, stages and checks, with no variants needed.",
    );
    if (found.language === "node") {
      lines.push('# link = ["node_modules"]   # so the ref\'s worktree has your dependencies');
    }
  }
  const marks: Mark[] = [];
  const text = lines
    .map((line, index) => {
      if (typeof line === "string") {
        return line;
      }
      marks.push({ line: index + 1, key: line.key, kind: line.kind, note: line.note });
      return `${line.text}  # ${line.kind === "guess" ? "GUESS" : "FILL IN"}: ${line.note}`;
    })
    .join("\n");
  return { text: `${text}\n`, marks };
}

const STARTER_CASES_TEXT = `${[
  { id: "example-1", input: "Replace this with one input to your system", key: "the right answer" },
  { id: "example-2", input: "Each line is one case", key: "its right answer" },
]
  .map((line) => JSON.stringify(line))
  .join("\n")}\n`;

/**
 * Writes a starter molabel.toml, and a starter cases file when the folder has none. It asks
 * nothing and never overwrites: an existing molabel.toml or starter cases file stops it.
 */
export function init(project: string): InitResult {
  if (existsSync(join(project, CONFIG_FILE))) {
    throw new InitRefused(
      `${CONFIG_FILE} already exists here, so init wrote nothing. Run molabel status.`,
    );
  }
  const found = detect(project);
  const wrote: string[] = [];
  if (found.cases === null) {
    if (existsSync(join(project, STARTER_CASES))) {
      throw new InitRefused(`${STARTER_CASES} already exists here, so init wrote nothing.`);
    }
  }
  const { text, marks } = starter(found, STARTER_CASES);
  writeFileSync(join(project, CONFIG_FILE), text, { flag: "wx" });
  wrote.push(CONFIG_FILE);
  if (found.cases === null) {
    writeFileSync(join(project, STARTER_CASES), STARTER_CASES_TEXT, { flag: "wx" });
    wrote.push(STARTER_CASES);
  }
  return { wrote, detected: found, marks, next: ["molabel", "status"] };
}

/** What init wrote and found, for a person. */
export function initText(result: InitResult): string {
  const { detected } = result;
  const lines = [
    `Wrote ${result.wrote.join(" and ")}.`,
    `Found: ${detected.language === "unknown" ? "no known language" : detected.language}${detected.packageManager === null ? "" : ` (${detected.packageManager})`}, ${detected.git ? "a git repository" : "not a git repository"}, ${detected.entry === null ? "no entry file" : `entry ${detected.entry}`}, ${detected.cases === null ? `no cases file${detected.casesFolder === null ? "" : ` (the folder ${detected.casesFolder} may hold cases)`}` : `cases ${detected.cases}`}.`,
  ];
  const guesses = result.marks.filter((mark) => mark.kind === "guess");
  const fills = result.marks.filter((mark) => mark.kind === "placeholder");
  lines.push(
    `${guesses.length} guesses to check and ${fills.length} placeholders to fill in, each marked on its line:`,
  );
  for (const mark of result.marks) {
    lines.push(
      `  ${CONFIG_FILE}:${mark.line} ${mark.key}: ${mark.kind === "guess" ? "GUESS" : "FILL IN"}: ${mark.note}`,
    );
  }
  lines.push("Next: molabel status");
  return `${lines.join("\n")}\n`;
}
