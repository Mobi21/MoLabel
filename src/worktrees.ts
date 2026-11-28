import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PROJECT_PLACEHOLDER, projectPathProblem } from "./config.ts";
import { replaceFile, requireRealStoreFolder } from "./lock.ts";
import { canonicalJson, type Hash, hashJson, hashText } from "./records.ts";
import { commandEnvironment, failureReason, runCommand } from "./runner.ts";
import { canonicalPath, GitError, git, type Repo } from "./variants.ts";

/** Names the folder that holds every project's worktrees, instead of the per-user cache. */
export const WORKTREES_ENV = "MOLABEL_WORKTREES";

/** The record of the worktrees molabel made for a project, in its store folder. */
export const RECORD_FILE = "worktrees.json";

/** The file in a worktree's git folder that holds its record's marker. */
const MARKER_FILE = "molabel-marker";

const RECORD_VERSION = 1;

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

/** molabel refused to touch a worktree, or its record is unreadable. Nothing was changed. */
export class WorktreeError extends Error {}

/** The `setup` command failed in a worktree. */
export class SetupError extends Error {}

/** A folder in `link` could not be linked, so `setup` runs instead. */
class LinkRefused extends Error {}

/**
 * The folder that holds the worktrees of every project, outside any repository, so a tool in
 * the worktree that looks in parent folders, as Node does for `node_modules`, never finds the
 * main checkout's. `MOLABEL_WORKTREES` overrides it.
 */
export function worktreesHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env[WORKTREES_ENV];
  if (override !== undefined && override !== "") {
    if (!isAbsolute(override)) {
      throw new WorktreeError(`${WORKTREES_ENV} must be an absolute path, not ${override}`);
    }
    return resolve(override);
  }
  return join(userCacheFolder(env, platform), "worktrees");
}

/** MoLabel's folder in the user's cache folder. */
export function userCacheFolder(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const absolute = (value: string | undefined) =>
    value !== undefined && isAbsolute(value) ? value : null;
  const home = homedir();
  const cache =
    platform === "win32"
      ? (absolute(env.LOCALAPPDATA) ?? join(home, "AppData", "Local"))
      : platform === "darwin"
        ? join(home, "Library", "Caches")
        : (absolute(env.XDG_CACHE_HOME) ?? join(home, ".cache"));
  return join(cache, "molabel");
}

/** The folder in `home` for this project's worktrees, named by a hash of the project's path. */
export function projectWorktrees(home: string, project: string): string {
  return join(home, hashText(canonicalPath(project)).slice(0, 16));
}

/** A worktree folder name for a ref: readable, short, and different for different refs. */
export function worktreeName(ref: string): string {
  const readable = ref.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40);
  return `${readable}-${hashText(ref).slice(0, 8)}`;
}

/** What molabel made in one worktree, as `worktrees.json` keeps it. */
export interface WorktreeEntry {
  readonly ref: string;
  /** The worktree's top, as made. */
  readonly path: string;
  /** Random; also written in the worktree's git folder, so a look-alike is not taken for it. */
  readonly marker: string;
  /** The links molabel made or was about to make, from the worktree's top with "/". */
  links: string[];
  /** The worktree's lockfiles when it was last linked or set up, or null. */
  lock: Hash | null;
  /** The setup command that ran, as canonical JSON, or null when none has. */
  setup: string | null;
}

type WorktreeRecord = Map<string, WorktreeEntry>;

function isEntry(value: unknown): value is WorktreeEntry {
  const entry = value as WorktreeEntry;
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof entry.ref === "string" &&
    typeof entry.path === "string" &&
    typeof entry.marker === "string" &&
    entry.marker.length > 0 &&
    Array.isArray(entry.links) &&
    entry.links.every((link) => typeof link === "string") &&
    (entry.lock === null || typeof entry.lock === "string") &&
    (entry.setup === null || typeof entry.setup === "string")
  );
}

function readRecord(store: string): WorktreeRecord {
  requireRealStoreFolder(store);
  const file = join(store, RECORD_FILE);
  if (!existsSync(file)) {
    return new Map();
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      v: number;
      worktrees: Record<string, unknown>;
    };
    if (parsed.v === RECORD_VERSION && Object.values(parsed.worktrees).every(isEntry)) {
      return new Map(Object.entries(parsed.worktrees as Record<string, WorktreeEntry>));
    }
  } catch {}
  throw new WorktreeError(
    `${file} cannot be read, so molabel does not know which worktrees it made and touches none`,
  );
}

function writeRecord(store: string, record: WorktreeRecord): void {
  const file = join(store, RECORD_FILE);
  const worktrees = Object.fromEntries(record);
  const text = `${JSON.stringify({ v: RECORD_VERSION, worktrees }, null, 2)}\n`;
  replaceFile(`${file}.${process.pid}.tmp`, text, file);
}

/** Whether `child` is `parent` or inside it, by whole names, so "..cache" is inside. */
function isInside(child: string, parent: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path.split(sep)[0] !== "..");
}

/** What is at `path`, without following a link. */
function kind(path: string): "missing" | "link" | "folder" | "other" {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) {
    return "missing";
  }
  return found.isSymbolicLink() ? "link" : found.isDirectory() ? "folder" : "other";
}

/**
 * The canonical path of `path`. For a missing path, the canonical path of the nearest folder
 * above it that exists, with the rest appended, so a missing path and the way git spells it
 * compare equal.
 */
function canonicalOrResolved(path: string): string {
  const resolved = resolve(path);
  const spelled = (name: string): string =>
    process.platform === "win32" ? name.toLowerCase() : name;
  try {
    return canonicalPath(resolved);
  } catch {
    const parent = dirname(resolved);
    return parent === resolved
      ? spelled(resolved)
      : join(canonicalOrResolved(parent), spelled(basename(resolved)));
  }
}

/** The worktrees git has registered for this repository; the main worktree comes first. */
function registeredWorktrees(repo: Repo): string[] {
  return git(["worktree", "list", "--porcelain"], repo.root)
    .replace(/\r/g, "")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => canonicalOrResolved(line.slice("worktree ".length)));
}

/** The git folder, in this repository's, of the worktree at `worktree`, by its `gitdir` file. */
function registeredGitFolder(repo: Repo, worktree: string): string | null {
  const folders = join(repo.commonDir, "worktrees");
  if (kind(folders) !== "folder") {
    return null;
  }
  for (const id of readdirSync(folders)) {
    const admin = join(folders, id);
    const gitdir = join(admin, "gitdir");
    if (kind(admin) === "folder" && kind(gitdir) === "other") {
      const listed = dirname(readFileSync(gitdir, "utf8").trim());
      if (canonicalOrResolved(listed) === worktree) {
        return admin;
      }
    }
  }
  return null;
}

function holdsMarker(admin: string, marker: string): boolean {
  const file = join(admin, MARKER_FILE);
  return kind(file) === "other" && readFileSync(file, "utf8") === marker;
}

/** The git folder a linked worktree's `.git` file points to, or null. */
function gitFolder(worktree: string): string | null {
  const file = join(worktree, ".git");
  if (kind(file) !== "other") {
    return null;
  }
  const found = /^gitdir: (.+)$/m.exec(readFileSync(file, "utf8"));
  return found?.[1] === undefined ? null : resolve(worktree, found[1].trim());
}

/**
 * Why molabel must not touch the worktree an entry records, or null when it may. It may only
 * when the folder is where the record says and outside the repository, neither it nor the
 * folder above it is a link, it holds the record's marker, and git lists it as a worktree of
 * this repository at exactly that path that is not the main worktree or the checkout molabel
 * runs in.
 */
function ownershipProblem(repo: Repo, entry: WorktreeEntry): string | null {
  const folder = resolve(entry.path);
  const base = dirname(folder);
  if (basename(folder) !== worktreeName(entry.ref)) {
    return `the record names it for ${entry.ref}, whose folder name is ${worktreeName(entry.ref)}`;
  }
  for (const path of [base, folder]) {
    const found = kind(path);
    if (found !== "folder") {
      return `${path} is ${found === "missing" ? "missing" : found === "link" ? "a link" : "not a folder"}`;
    }
  }
  const real = canonicalPath(folder);
  if (real !== canonicalOrResolved(join(canonicalPath(base), basename(folder)))) {
    return `${folder} is really ${real}`;
  }
  if (isInside(real, canonicalPath(repo.root)) || isInside(real, repo.commonDir)) {
    return "it is inside the repository";
  }
  const admin = gitFolder(folder);
  if (admin === null) {
    return "it has no .git file of a linked worktree";
  }
  if (!isInside(canonicalOrResolved(admin), join(repo.commonDir, "worktrees"))) {
    return `its git folder ${admin} is not a worktree of this repository`;
  }
  if (!holdsMarker(admin, entry.marker)) {
    return "its marker does not match molabel's record";
  }
  const registered = registeredWorktrees(repo);
  const at = registered.indexOf(real);
  if (at < 0) {
    return "git does not list it as a worktree of this repository";
  }
  if (at === 0 || real === canonicalOrResolved(repo.root)) {
    return "it is the main checkout";
  }
  return null;
}

function requireOwned(repo: Repo, entry: WorktreeEntry): void {
  const problem = ownershipProblem(repo, entry);
  if (problem !== null) {
    throw new WorktreeError(
      `molabel will not use or delete ${entry.path}: ${problem}. It touched nothing there. If it is not yours, delete it yourself, then run again.`,
    );
  }
}

/**
 * Removes git's registration of the missing worktree an entry records, and only that one, or
 * returns why it removed nothing. Git takes the last names of a path as a worktree's, so a
 * relative or short path could name someone else's. So the path must be absolute and named
 * for the ref, git must list a worktree at exactly that path, and that worktree's git folder
 * must hold the record's marker.
 */
function forgetRegistration(repo: Repo, entry: WorktreeEntry): string | null {
  const folder = entry.path;
  if (!isAbsolute(folder)) {
    return "it is not an absolute path";
  }
  if (basename(folder) !== worktreeName(entry.ref)) {
    return `the record names it for ${entry.ref}, whose folder name is ${worktreeName(entry.ref)}`;
  }
  if (kind(folder) !== "missing") {
    throw new WorktreeError(`${folder} came back while molabel was forgetting it`);
  }
  const wanted = canonicalOrResolved(folder);
  if (!registeredWorktrees(repo).slice(1).includes(wanted)) {
    return "git lists no worktree at exactly that path";
  }
  const admin = registeredGitFolder(repo, wanted);
  if (admin === null || !holdsMarker(admin, entry.marker)) {
    return "the worktree git lists there does not hold molabel's marker";
  }
  git(["worktree", "remove", "--force", folder], repo.root);
  return null;
}

/**
 * The path of `link`, a "/" path from the worktree's top, after checking that each folder
 * above it is a real folder, not a link, so nothing is made or removed outside the worktree.
 * A missing folder is made when `make` is set; otherwise the result is null.
 */
function pathInWorktree(worktree: string, link: string, make: boolean): string | null {
  const parts = link.split(/[\\/]/).filter((part) => part !== "" && part !== ".");
  let current = worktree;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const found = kind(current);
    if (found === "missing") {
      if (!make) {
        return null;
      }
      mkdirSync(current);
    } else if (found !== "folder") {
      throw new WorktreeError(
        `${current} in the worktree is ${found === "link" ? "a link" : "not a folder"}, so molabel will not link or remove anything under it`,
      );
    }
  }
  return join(current, ...parts.slice(-1));
}

/** Removes a link without following it, so its target is never touched. False if none. */
export function removeLink(path: string): boolean {
  if (kind(path) !== "link") {
    return false;
  }
  unlinkSync(path);
  return true;
}

/**
 * Removes every link the record lists in the worktree, whatever the config says now, and
 * returns what it left alone. Call it only on a worktree that passed `requireOwned`. A
 * recorded path is used only when `link` in the config would accept it, and anything at it
 * that is not a link is left alone.
 */
function removeRecordedLinks(
  store: string,
  record: WorktreeRecord,
  entry: WorktreeEntry,
): string[] {
  const left: string[] = [];
  for (const link of entry.links) {
    const problem = projectPathProblem(link);
    if (problem !== null) {
      left.push(
        `the record lists ${JSON.stringify(link)} as a link, which molabel left alone: ${problem}`,
      );
      continue;
    }
    const path = pathInWorktree(entry.path, link, false);
    if (path !== null && !removeLink(path) && kind(path) !== "missing") {
      left.push(`the record lists ${path} as a link, but it is not one, so molabel left it alone`);
    }
  }
  entry.links = [];
  writeRecord(store, record);
  return left;
}

/**
 * Stops when a `link` path, or a folder above it in the worktree, is a link the record does
 * not list, since an install would write through it. Call it after the recorded links are
 * removed, so every link left is one molabel did not make.
 */
function refuseUnrecordedLinks(worktree: string, links: readonly string[]): void {
  for (const link of links) {
    let current = worktree;
    for (const part of link.split(/[\\/]/).filter((name) => name !== "" && name !== ".")) {
      current = join(current, part);
      const found = kind(current);
      if (found === "link") {
        throw new WorktreeError(
          `${current} in the worktree is a link molabel did not make, so it neither links nor runs setup there. Remove it, then run again.`,
        );
      }
      if (found !== "folder") {
        break;
      }
    }
  }
}

/**
 * Why the ref's project folder cannot be used, or null. Each folder of the prefix must be a
 * real folder in the worktree, not a link, so nothing runs outside it.
 */
function projectFolderProblem(folder: string, prefix: string, ref: string): string | null {
  let current = folder;
  for (const part of prefix.split("/").filter((name) => name !== "")) {
    current = join(current, part);
    const found = kind(current);
    if (found === "missing") {
      return `${ref} has no ${prefix} folder, where the project is`;
    }
    if (found !== "folder") {
      return `${current} in the worktree of ${ref} is ${found === "link" ? "a link" : "a file"}, not the project's folder, so molabel runs nothing there`;
    }
  }
  return null;
}

/**
 * Links `link` in the worktree to the folder `target`. On Windows it is a directory junction,
 * which needs no administrator rights. The link is recorded before it is made, so a crash
 * never leaves a link molabel does not know of. Anything already at the path is left alone,
 * and linking is refused.
 */
function linkFolder(
  store: string,
  record: WorktreeRecord,
  entry: WorktreeEntry,
  target: string,
  link: string,
): void {
  const path = pathInWorktree(entry.path, link, true) as string;
  if (kind(path) !== "missing") {
    throw new LinkRefused(
      `the worktree already has ${link}, which molabel did not link, so it is left alone`,
    );
  }
  entry.links.push(link);
  writeRecord(store, record);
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
  /** Why the ref's trials cannot run, when the ref has no usable project folder. */
  readonly projectProblem: string | null;
  /** What molabel found and left alone, such as a recorded link that is not a link. */
  readonly notes: readonly string[];
}

/** Makes the project's folder in the worktrees home, a real folder outside the repository. */
function worktreesFolder(repo: Repo, project: string, home: string): string {
  const base = projectWorktrees(home, project);
  // Before anything is made, and again after, in case a folder on the way is a link.
  const refuseInside = (real: string): void => {
    for (const inside of [canonicalPath(repo.root), repo.commonDir]) {
      if (isInside(real, inside)) {
        throw new WorktreeError(
          `worktrees must be kept outside the repository, but ${base} is in ${inside}. Set ${WORKTREES_ENV} to a folder outside it.`,
        );
      }
    }
  };
  refuseInside(canonicalOrResolved(base));
  mkdirSync(home, { recursive: true });
  if (kind(base) === "missing") {
    mkdirSync(base);
  }
  if (kind(base) !== "folder") {
    throw new WorktreeError(`${base} is not a folder molabel can keep worktrees in`);
  }
  refuseInside(canonicalPath(base));
  return base;
}

/**
 * Removes a worktree the record names, after every ownership check: its recorded links first,
 * then its folder, which `rmSync` deletes without following a link, then git's registration
 * of it alone. A folder already gone only loses its registration. Returns null, or why git's
 * registration was left, when it could not be shown to be molabel's. The entry leaves the
 * record either way, since it names nothing molabel may touch.
 */
function removeWorktree(
  repo: Repo,
  store: string,
  record: WorktreeRecord,
  name: string,
): string | null {
  const entry = record.get(name) as WorktreeEntry;
  if (isAbsolute(entry.path) && kind(entry.path) !== "missing") {
    requireOwned(repo, entry);
    removeRecordedLinks(store, record, entry);
    rmSync(entry.path, { recursive: true, force: true });
  }
  const problem = forgetRegistration(repo, entry);
  record.delete(name);
  writeRecord(store, record);
  return problem === null
    ? null
    : `${entry.path}: molabel removed nothing from git, as ${problem}, and dropped it from its record`;
}

/**
 * The worktree molabel keeps for `ref`, checked out at `commit`, in this project's folder in
 * the worktrees home. A worktree the record names is reused once it passes every ownership
 * check; one whose folder is gone is made again. A folder the record does not name is never
 * used or deleted. Before the checkout, every link the record lists is removed.
 *
 * Then its dependencies: when `link` is set and the worktree's lockfiles equal the main
 * checkout's, each folder is linked from the main checkout. Otherwise, or when a path is
 * already taken, the links are removed and `setup` runs, once per worktree and again when its
 * lockfiles or the command change. With neither set, nothing is installed.
 */
export async function prepareWorktree(options: {
  readonly repo: Repo;
  readonly project: string;
  /** The project's store folder, which holds the record. */
  readonly store: string;
  /** The worktrees home, from `worktreesHome`. */
  readonly home: string;
  readonly ref: string;
  readonly commit: string;
  readonly setup: readonly string[] | null;
  readonly link: readonly string[];
  readonly stop?: AbortSignal | undefined;
}): Promise<Worktree> {
  const { repo, project, store, ref, link } = options;
  const base = worktreesFolder(repo, project, options.home);
  const record = readRecord(store);
  const name = worktreeName(ref);
  const folder = join(base, name);

  const notes: string[] = [];
  let entry = record.get(name);
  // Gone, or made where the worktrees home was before: removed, and made again here.
  if (entry !== undefined && (kind(entry.path) === "missing" || resolve(entry.path) !== folder)) {
    const left = removeWorktree(repo, store, record, name);
    if (left !== null) {
      notes.push(left);
    }
    entry = undefined;
  }
  const made = entry === undefined;
  if (entry === undefined) {
    if (kind(folder) !== "missing") {
      throw new WorktreeError(
        `${folder} is there already, but molabel has no record of making it, so it is left alone. If it is not yours, delete it yourself, then run again.`,
      );
    }
    entry = {
      ref,
      path: folder,
      marker: randomBytes(16).toString("hex"),
      links: [],
      lock: null,
      setup: null,
    };
    record.set(name, entry);
    writeRecord(store, record);
    git(["worktree", "add", "--detach", folder, options.commit], repo.root);
    const admin = gitFolder(folder);
    if (admin === null) {
      throw new GitError(`git worktree add made ${folder} with no .git file`);
    }
    writeFileSync(join(admin, MARKER_FILE), entry.marker, { flag: "wx" });
  }
  requireOwned(repo, entry);
  notes.push(...removeRecordedLinks(store, record, entry));
  if (!made) {
    git(["checkout", "--detach", "--force", "-q", options.commit], folder);
  }
  const worktreeProject = join(folder, repo.prefix);
  const projectProblem = projectFolderProblem(folder, repo.prefix, ref);
  const result = (dependencies: Dependencies, linkProblem: string | null): Worktree => ({
    folder,
    project: worktreeProject,
    made,
    dependencies,
    linkProblem,
    projectProblem,
    notes,
  });
  if (projectProblem !== null) {
    return result({ how: "none" }, null);
  }
  refuseUnrecordedLinks(
    folder,
    link.map((path) => `${repo.prefix}${path}`),
  );

  const lock = lockState(worktreeProject);
  let linkProblem: string | null = null;
  if (link.length > 0) {
    if (lock !== lockState(project)) {
      linkProblem = "the lockfiles differ from the main checkout's";
    } else {
      try {
        for (const path of link) {
          const target = join(project, path);
          if (!existsSync(target)) {
            throw new LinkRefused(`the main checkout has no ${path}`);
          }
          linkFolder(store, record, entry, target, `${repo.prefix}${path}`);
        }
        entry.lock = lock;
        entry.setup = null;
        writeRecord(store, record);
        return result({ how: "linked", folders: link }, null);
      } catch (error) {
        if (error instanceof WorktreeError) {
          throw error;
        }
        linkProblem = `linking failed: ${(error as Error).message}`;
      }
    }
    // Before setup runs: an install through a link would change the main checkout.
    notes.push(...removeRecordedLinks(store, record, entry));
  }
  if (options.setup === null) {
    return result({ how: "none" }, linkProblem);
  }
  const setup = canonicalJson(options.setup);
  if (entry.setup === setup && entry.lock === lock) {
    return result({ how: "set up already" }, linkProblem);
  }
  entry.setup = null;
  writeRecord(store, record);
  requireOwned(repo, entry);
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
  entry.lock = lock;
  entry.setup = setup;
  writeRecord(store, record);
  return result({ how: "setup ran" }, linkProblem);
}

/** What `removeWorktrees` did. */
export interface Cleaned {
  /** The worktrees removed, by folder. */
  readonly removed: readonly string[];
  /** Folders left alone, each with the reason. */
  readonly left: readonly string[];
}

/**
 * Removes each worktree the record names that passes every ownership check. Worktrees that
 * fail one, and folders in this project's worktrees folder that the record does not name, are
 * left alone and named. The next `compare` makes what it needs again.
 */
export function removeWorktrees(options: {
  readonly repo: Repo;
  readonly project: string;
  readonly store: string;
  readonly home: string;
}): Cleaned {
  const { repo, store } = options;
  const record = readRecord(store);
  const removed: string[] = [];
  const left: string[] = [];
  for (const [name, entry] of [...record]) {
    try {
      const problem = removeWorktree(repo, store, record, name);
      if (problem === null) {
        removed.push(entry.path);
      } else {
        left.push(problem);
      }
    } catch (error) {
      if (!(error instanceof WorktreeError)) {
        throw error;
      }
      left.push(error.message);
    }
  }
  const base = projectWorktrees(options.home, options.project);
  const found = kind(base);
  if (found === "folder") {
    const recorded = new Set([...record.values()].map((entry) => resolve(entry.path)));
    for (const name of readdirSync(base)) {
      if (!recorded.has(join(base, name))) {
        left.push(`${join(base, name)}: molabel has no record of making it`);
      }
    }
  } else if (found !== "missing") {
    left.push(`${base}: it is not a folder, so molabel did not look inside`);
  }
  return { removed, left };
}
