import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

/** Runs git without a shell, with its input closed, and returns what it printed. */
export function git(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", args, {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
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
 * The files in `grading`, molabel.toml and the cases file, are left out: what in them can change
 * a trial is already in the case keys, the variant settings and the evaluation hash, and the
 * rest only grades, so an edit to a key, a part, a check or a claim reruns no trial.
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
    const present = inputs.filter((input) => existsSync(join(project, input)));
    if (present.length > 0) {
      git(["--literal-pathspecs", "add", "--force", "--", ...present], project, env);
    }
    git(
      [
        "--literal-pathspecs",
        "rm",
        "-r",
        "--cached",
        "-q",
        "--ignore-unmatch",
        "--",
        STORE_FOLDER,
        ...grading,
      ],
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
 * A commit's tree without the files in `grading`, paths relative to `project`, so it can be
 * compared with `workingTreeHash`, which leaves them out too. With none, the commit's tree.
 */
export function commitTreeHash(
  project: string,
  repo: Repo,
  commit: string,
  grading: readonly string[],
): Hash {
  const folder = mkdtempSync(join(tmpdir(), "molabel-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(folder, "index") };
    git(["read-tree", commit], repo.root, env);
    if (grading.length > 0) {
      git(
        ["--literal-pathspecs", "rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", ...grading],
        project,
        env,
      );
    }
    return git(["write-tree"], project, env).trim();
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
