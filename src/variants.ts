import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { STORE_FOLDER } from "./config.ts";
import type { Hash } from "./records.ts";

/** A git command failed, or git could not be started. */
export class GitError extends Error {}

/**
 * The repository has an initialized submodule, or a repository inside it, so its tree would
 * record only the submodule's commit and miss edits inside it.
 */
export class SubmoduleError extends GitError {
  readonly paths: readonly string[];

  constructor(paths: readonly string[]) {
    super(
      `this repository has initialized submodules (${paths.join(", ")}), which molabel does not support yet: it cannot see edits inside a submodule, so it neither hashes the working tree nor compares it`,
    );
    this.paths = paths;
  }
}

/** Runs git without a shell, with its input closed or given, and returns what it printed. */
export function git(
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  input?: string,
): string {
  const result = spawnSync("git", args, {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
    ...(input === undefined
      ? { stdio: ["ignore", "pipe", "pipe"] }
      : { input, stdio: ["pipe", "pipe", "pipe"] }),
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new GitError(`could not start git: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const last = result.stderr.trim().split("\n").at(-1)?.trim();
    throw new GitError(`git ${args[0]} failed${last ? `: ${last}` : ""}`);
  }
  return result.stdout;
}

/** The git checkout a project folder is in. */
export interface Repo {
  /** The top of the checkout. */
  readonly root: string;
  /** The project folder's path from the top, with "/" and a trailing "/", or "". */
  readonly prefix: string;
  /** This checkout's index file. */
  readonly index: string;
  /** The repository's shared git folder, the same for every worktree of it. */
  readonly commonDir: string;
}

/** The path as the file system spells it, so two spellings of one folder compare equal. */
export function canonicalPath(path: string): string {
  const real = realpathSync.native(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** The checkout `project` is in, or null when it is not in one or git cannot start. */
export function findRepo(project: string): Repo | null {
  let out: string;
  try {
    out = git(
      ["rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "index", "--git-common-dir"],
      project,
    );
  } catch {
    return null;
  }
  const [root, prefix, index, commonDir] = out.replace(/\r/g, "").split("\n");
  if (root === undefined || prefix === undefined || index === undefined || !commonDir) {
    throw new GitError(`git rev-parse printed ${JSON.stringify(out)}`);
  }
  return {
    root: resolve(root),
    prefix,
    index: resolve(project, index),
    commonDir: canonicalPath(resolve(project, commonDir)),
  };
}

/**
 * The git tree of the working tree as it is on disk: tracked files as edited, untracked files
 * that are not ignored, and the ignored paths listed in `inputs`. The store folder is never
 * part of it. It is computed in a copy of the index, so the user's index, stash and files are
 * untouched; git writes the blobs it hashes to its object store, as `git stash create` does.
 * A clean checkout with no untracked files or inputs gives the tree of HEAD. Throws
 * `SubmoduleError` when the tree would hold an initialized submodule or nested repository.
 *
 * The files in `grading`, molabel.toml and the cases file, are left out unless `inputs` lists
 * them: what in them can change a trial is already in the case keys, the variant settings and
 * the evaluation hash, and the rest only grades, so an edit to a part, a check or a claim reruns
 * no trial. A grading file outside the repository is not in the tree anyway.
 */
export function workingTreeHash(
  project: string,
  repo: Repo,
  inputs: readonly string[],
  grading: readonly string[] = [],
): Hash {
  const folder = mkdtempSync(join(tmpdir(), "molabel-index-"));
  try {
    const index = join(folder, "index");
    if (existsSync(repo.index)) {
      copyFileSync(repo.index, index);
    }
    const env = { ...process.env, GIT_INDEX_FILE: index };
    // No exclude pathspec here: git refuses one that names an ignored folder, and the store
    // folder is removed from the copy below.
    git(["add", "--all", "--", ":/"], project, env);
    removeFromIndex(repo, leftOut(project, repo, inputs, grading), env);
    const present = inputs.filter((input) => existsSync(join(project, input)));
    if (present.length > 0) {
      git(["--literal-pathspecs", "add", "--force", "--", ...present], project, env);
    }
    git(
      ["--literal-pathspecs", "rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", STORE_FOLDER],
      project,
      env,
    );
    const submodules = git(["ls-files", "--stage", "-z"], repo.root, env)
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1))
      .filter((path) => existsSync(join(repo.root, path, ".git")));
    if (submodules.length > 0) {
      throw new SubmoduleError(submodules);
    }
    return git(["write-tree"], project, env).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * The files in `grading`, paths relative to `project`, that a tree leaves out, as paths from
 * the top of the repository: those inside it that `inputs` does not list, itself or by a
 * folder that holds it.
 */
function leftOut(
  project: string,
  repo: Repo,
  inputs: readonly string[],
  grading: readonly string[],
): string[] {
  // From the top by the project folder's prefix, so two spellings of one folder never differ.
  const fromTop = (file: string) =>
    posix.normalize(repo.prefix + relative(project, resolve(project, file)).split(sep).join("/"));
  const listed = inputs.map(fromTop);
  // An input that is a folder lists every file under it.
  const isListed = (path: string) =>
    listed.some((input) => path === input || path.startsWith(`${input.replace(/\/$/, "")}/`));
  return grading
    .map(fromTop)
    .filter(
      (path) =>
        !isListed(path) &&
        path !== ".." &&
        !path.startsWith("../") &&
        !posix.isAbsolute(path) &&
        !isAbsolute(path),
    );
}

/** Drops paths from the index `env` names, whatever state they are in on disk. */
function removeFromIndex(repo: Repo, paths: readonly string[], env: NodeJS.ProcessEnv): void {
  if (paths.length > 0) {
    // On stdin, one path per NUL, so any number of paths fits: a command line has a limit.
    git(
      ["update-index", "--force-remove", "-z", "--stdin"],
      repo.root,
      env,
      `${paths.join("\0")}\0`,
    );
  }
}

/**
 * A commit's tree hashed as `workingTreeHash` hashes the working tree: without the files in
 * `grading` that `inputs` does not list, so identical trees compare equal.
 */
export function commitTreeHash(
  project: string,
  repo: Repo,
  commit: string,
  inputs: readonly string[],
  grading: readonly string[],
): Hash {
  const folder = mkdtempSync(join(tmpdir(), "molabel-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(folder, "index") };
    git(["read-tree", commit], repo.root, env);
    removeFromIndex(repo, leftOut(project, repo, inputs, grading), env);
    return git(["write-tree"], repo.root, env).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The commit and tree a ref names. */
export function resolveRef(repo: Repo, ref: string): { commit: string; tree: Hash } {
  if (ref === "" || ref.startsWith("-")) {
    throw new GitError(`${JSON.stringify(ref)} is not a git ref`);
  }
  let out: string;
  try {
    out = git(["rev-parse", `${ref}^{commit}`, `${ref}^{tree}`], repo.root);
  } catch {
    throw new GitError(`${ref} does not name a commit in this repository`);
  }
  const [commit, tree] = out.trim().split(/\s+/);
  if (commit === undefined || tree === undefined) {
    throw new GitError(`git rev-parse printed ${JSON.stringify(out)}`);
  }
  return { commit, tree };
}

/** Reuse a saved trial tree when every changed path is now exclusively calibration
 * material. This also works for stores written before a judge named those paths. */
export function savedCalibrationTree(
  project: string,
  repo: Repo,
  inputs: readonly string[],
  known: readonly string[],
  tree: Hash,
  stored: readonly (Hash | null)[],
): Hash {
  const previous = new Set(
    stored.filter((id): id is Hash => id !== null && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)),
  );
  if (!previous.size || previous.has(tree)) return tree;
  const excluded = new Set(leftOut(project, repo, inputs, known));
  if (!excluded.size) return tree;
  // A copied store or git garbage collection may leave a saved tree unavailable.
  const objects = git(
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    repo.root,
    undefined,
    `${[...previous].join("\n")}\n`,
  );
  // Prefer the most recently saved variant when several trees collapse to the same inputs.
  for (const line of objects.trimEnd().split(/\r?\n/).reverse()) {
    const [saved, type] = line.split(" ");
    if (!saved || type !== "tree") continue;
    const paths = git(
      ["diff-tree", "--no-renames", "--no-commit-id", "--name-only", "-r", "-z", saved, tree],
      repo.root,
    )
      .split("\0")
      .filter(Boolean);
    if (paths.every((path) => excluded.has(path))) return saved;
  }
  return tree;
}
