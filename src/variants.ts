import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PROJECT_PLACEHOLDER, STORE_FOLDER } from "./config.ts";
import { canonicalJson, type Hash, hashJson, hashText } from "./records.ts";
import { commandEnvironment, failureReason, runCommand } from "./runner.ts";

/** The folder under the store that holds the worktrees `compare` keeps. */
export const WORKTREES = "worktrees";

/** How long `setup` may run in a fresh worktree. */
const SETUP_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * The lockfiles whose contents decide whether a worktree can share the main checkout's
 * dependencies, and whether `setup` must run again. Only those present count.
 */
export const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "requirements.txt",
  "Cargo.lock",
  "go.sum",
];

/** A git command failed, or git could not be started. */
export class GitError extends Error {}

/** The `setup` command failed in a worktree. */
export class SetupError extends Error {}

/** Runs git without a shell, with its input closed, and returns what it printed. */
function git(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): string {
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
function canonicalPath(path: string): string {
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
 * A clean checkout with no untracked files or inputs gives the tree of HEAD.
 */
export function workingTreeHash(project: string, repo: Repo, inputs: readonly string[]): Hash {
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
      ["--literal-pathspecs", "rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", STORE_FOLDER],
      project,
      env,
    );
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

/** A worktree folder name for a ref: readable, short, and different for different refs. */
export function worktreeName(ref: string): string {
  const readable = ref.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40);
  return `${readable}-${hashText(ref).slice(0, 8)}`;
}

/** Removes a link without following it, so its target is never touched. False if none. */
export function removeLink(path: string): boolean {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined || !found.isSymbolicLink()) {
    return false;
  }
  unlinkSync(path);
  return true;
}

/**
 * Links `path` to the folder `target`. On Windows it is a directory junction, which needs no
 * administrator rights. Whatever is at `path` already is removed first: a link by unlinking
 * it, a folder `setup` made by deleting it, which never follows a link inside it.
 */
export function linkFolder(target: string, path: string): void {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found?.isSymbolicLink()) {
    if (resolve(dirname(path), readlinkSync(path)) === resolve(target)) {
      return;
    }
    unlinkSync(path);
  } else if (found !== undefined) {
    rmSync(path, { recursive: true, force: true });
  }
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

/**
 * One hash of the lockfiles present in a folder, so two folders can be compared. Line endings
 * are read as "\n", because git may check a worktree's files out with "\r\n" when the main
 * checkout's copy has "\n".
 */
export function lockState(folder: string): Hash {
  const present: [string, Hash][] = [];
  for (const name of LOCKFILES) {
    const path = join(folder, name);
    if (existsSync(path)) {
      present.push([name, hashText(readFileSync(path, "latin1").replaceAll("\r\n", "\n"))]);
    }
  }
  return hashJson(present);
}

/** What was done to a worktree's dependencies, kept beside it in `<name>.json`. */
interface DependencyState {
  /** The worktree's lockfiles when it was last linked or set up. */
  readonly lock: Hash;
  /** The setup command that ran, as canonical JSON, or null when the folders were linked. */
  readonly setup: string | null;
}

function readState(file: string): DependencyState | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as DependencyState;
    return typeof parsed.lock === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** How a worktree got its dependencies this time. */
export type Dependencies =
  | { readonly how: "linked"; readonly folders: readonly string[] }
  | { readonly how: "setup ran" | "set up already" }
  | { readonly how: "none" };

export interface Worktree {
  /** The top of the worktree. */
  readonly folder: string;
  /** The project folder inside it, which `{project}` names for the ref's trials. */
  readonly project: string;
  /** Whether it was made now, rather than reused. */
  readonly made: boolean;
  readonly dependencies: Dependencies;
  /** Why linking was given up for `setup`, when it was. */
  readonly linkProblem: string | null;
}

/** Whether `folder` is a working worktree of this repository, with its top at `folder`. */
function isWorktreeOf(folder: string, repo: Repo): boolean {
  if (!existsSync(join(folder, ".git"))) {
    return false;
  }
  try {
    const [top, common] = git(["rev-parse", "--show-toplevel", "--git-common-dir"], folder)
      .replace(/\r/g, "")
      .split("\n");
    return (
      top !== undefined &&
      common !== undefined &&
      canonicalPath(resolve(top)) === canonicalPath(folder) &&
      canonicalPath(resolve(folder, common)) === repo.commonDir
    );
  } catch {
    return false;
  }
}

/**
 * Deletes a worktree folder. The links in `links` are removed first, and the deletion never
 * follows a link or junction, so nothing outside the folder is touched. Then git forgets the
 * worktree.
 */
function removeWorktreeFolder(
  folder: string,
  prefix: string,
  links: readonly string[],
  repo: Repo,
): void {
  for (const link of links) {
    removeLink(join(folder, prefix, link));
  }
  rmSync(folder, { recursive: true, force: true });
  git(["worktree", "prune"], repo.root);
}

/**
 * The worktree molabel keeps for `ref` under `.molabel/worktrees/`, checked out at `commit`.
 * It is reused across runs and moved to the ref's current commit. A folder that is missing,
 * or that is not a sound worktree of this repository, is made again.
 *
 * Then its dependencies: when `link` is set and the worktree's lockfiles equal the main
 * checkout's, each folder is linked from the main checkout. Otherwise, or when linking
 * fails, the links are removed and `setup` runs, once per worktree and again when its
 * lockfiles change. With neither set, nothing is installed.
 */
export async function prepareWorktree(options: {
  readonly repo: Repo;
  readonly project: string;
  readonly ref: string;
  readonly commit: string;
  readonly setup: readonly string[] | null;
  readonly link: readonly string[];
  readonly stop?: AbortSignal | undefined;
}): Promise<Worktree> {
  const { repo, project, ref, link } = options;
  const base = join(project, STORE_FOLDER, WORKTREES);
  mkdirSync(base, { recursive: true });
  const name = worktreeName(ref);
  const folder = join(base, name);
  const stateFile = join(base, `${name}.json`);

  const made = !isWorktreeOf(folder, repo);
  if (made) {
    if (existsSync(folder)) {
      removeWorktreeFolder(folder, repo.prefix, link, repo);
    }
    rmSync(stateFile, { force: true });
    git(["worktree", "prune"], repo.root);
    git(["worktree", "add", "--detach", "--force", folder, options.commit], repo.root);
  } else {
    git(["checkout", "--detach", "--force", "-q", options.commit], folder);
  }
  const worktreeProject = join(folder, repo.prefix);

  const lock = lockState(worktreeProject);
  let linkProblem: string | null = null;
  if (link.length > 0) {
    if (lock !== lockState(project)) {
      linkProblem = "the lockfiles differ from the main checkout's";
    } else {
      try {
        for (const entry of link) {
          const target = join(project, entry);
          if (!existsSync(target)) {
            throw new Error(`the main checkout has no ${entry}`);
          }
          linkFolder(target, join(worktreeProject, entry));
        }
        writeFileSync(stateFile, JSON.stringify({ lock, setup: null }));
        return {
          folder,
          project: worktreeProject,
          made,
          dependencies: { how: "linked", folders: link },
          linkProblem,
        };
      } catch (error) {
        linkProblem = `linking failed: ${(error as Error).message}`;
      }
    }
    // Before setup runs: an install through a link would change the main checkout.
    for (const entry of link) {
      removeLink(join(worktreeProject, entry));
    }
  }
  if (options.setup === null) {
    return { folder, project: worktreeProject, made, dependencies: { how: "none" }, linkProblem };
  }
  const setup = canonicalJson(options.setup);
  const state = readState(stateFile);
  if (state !== null && state.setup === setup && state.lock === lock) {
    return {
      folder,
      project: worktreeProject,
      made,
      dependencies: { how: "set up already" },
      linkProblem,
    };
  }
  rmSync(stateFile, { force: true });
  const argv = options.setup.map((part) => part.replaceAll(PROJECT_PLACEHOLDER, worktreeProject));
  const ended = await runCommand(
    argv,
    worktreeProject,
    commandEnvironment({}),
    SETUP_TIMEOUT_MS,
    options.stop,
  );
  const reason =
    ended.cut === "stopped" ? "stopped" : failureReason(ended, argv[0] as string, SETUP_TIMEOUT_MS);
  if (reason !== null) {
    throw new SetupError(
      `setup ${JSON.stringify(options.setup)} in the worktree of ${ref}: ${reason}`,
    );
  }
  writeFileSync(stateFile, JSON.stringify({ lock, setup }));
  return {
    folder,
    project: worktreeProject,
    made,
    dependencies: { how: "setup ran" },
    linkProblem,
  };
}

/**
 * Removes every worktree molabel keeps for this project, each link in it first, and the
 * record of what was installed. Returns the names removed. The next `compare` makes what it
 * needs again.
 */
export function removeWorktrees(project: string, repo: Repo, link: readonly string[]): string[] {
  const base = join(project, STORE_FOLDER, WORKTREES);
  if (!existsSync(base)) {
    return [];
  }
  const removed: string[] = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    const path = join(base, entry.name);
    if (entry.isDirectory()) {
      removeWorktreeFolder(path, repo.prefix, link, repo);
      removed.push(entry.name);
    } else if (entry.name.endsWith(".json")) {
      rmSync(path, { force: true });
    }
  }
  git(["worktree", "prune"], repo.root);
  return removed;
}
